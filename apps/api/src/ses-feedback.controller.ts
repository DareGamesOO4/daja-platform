import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  ServiceUnavailableException,
  UnauthorizedException
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiConsumes } from '@nestjs/swagger';
import MessageValidator from 'sns-validator';
import { z } from 'zod';
import type { AppConfig } from '@daja/config';
import { recordSesFeedback, type Database } from '@daja/database';
import { CONFIG, DATABASE } from './tokens.js';
import { contractBody } from './runtime/api-contract.js';

const envelope = z.object({
  Type: z.enum(['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation']),
  MessageId: z.uuid(),
  TopicArn: z.string(),
  Message: z.string(),
  Timestamp: z.iso.datetime({ offset: true }),
  Subject: z.string().optional(),
  SignatureVersion: z.enum(['1', '2']),
  Signature: z.string().min(1).max(2048),
  SigningCertURL: z.string(),
  Token: z.string().optional(),
  SubscribeURL: z.string().optional()
});

@Controller('email')
export class SesFeedbackController {
  private readonly validator = new MessageValidator();
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly db: Database
  ) {}

  @Post('ses-feedback')
  @HttpCode(204)
  @Throttle({ default: { limit: 1500, ttl: 60000 } })
  @ApiConsumes('text/plain', 'application/json')
  @contractBody(envelope)
  async receive(@Body() input: unknown) {
    const parsed = envelope.safeParse(input);
    if (!parsed.success) throw new BadRequestException('Invalid SNS envelope');
    const message = parsed.data;
    const topic = this.config.SES_FEEDBACK_TOPIC_ARN;
    if (!topic || message.TopicArn !== topic || topic.split(':')[3] !== this.config.SES_REGION)
      throw new UnauthorizedException();
    const origin = 'https://sns.' + this.config.SES_REGION + '.amazonaws.com';
    const cert = message.SigningCertURL;
    if (
      !cert.startsWith(origin + '/') ||
      !/^\/SimpleNotificationService-[a-zA-Z0-9_-]+\.pem$/.test(cert.slice(origin.length))
    )
      throw new UnauthorizedException();
    if (message.Type !== 'Notification' && (!message.Token || !message.SubscribeURL))
      throw new BadRequestException('Missing SNS confirmation fields');
    await new Promise<void>((resolve, reject) =>
      this.validator.validate(message, (err) => {
        if (!err) resolve();
        else if (err.message === 'The message signature is invalid.')
          reject(new UnauthorizedException());
        else reject(new ServiceUnavailableException('SNS signature could not be verified'));
      })
    );
    if (message.Type === 'Notification') {
      await recordSesFeedback(this.db.pool, message.Message, message.MessageId, {
        topicArn: topic,
        timestamp: message.Timestamp
      });
      return;
    }
    const subscribed = message.Type === 'SubscriptionConfirmation';
    if (subscribed) {
      if (!message.Token) throw new BadRequestException('Missing confirmation token');
      const confirm = new URL(origin);
      confirm.search = new URLSearchParams({
        Action: 'ConfirmSubscription',
        TopicArn: topic,
        Token: message.Token
      }).toString();
      const result = await fetch(confirm, { redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (!result.ok) throw new ServiceUnavailableException('SNS subscription confirmation failed');
    }
    // A delayed/replayed confirmation must not reset an already drained queue.
    await this.db.query(
      `INSERT INTO ses_feedback_webhooks(topic_arn,subscription_changed_at,subscribed)
      VALUES($1,$2,$3) ON CONFLICT(topic_arn) DO UPDATE SET subscription_changed_at=excluded.subscription_changed_at,
      subscribed=excluded.subscribed, active_since=NULL, sqs_drained_at=NULL
      WHERE ses_feedback_webhooks.subscription_changed_at < excluded.subscription_changed_at`,
      [topic, message.Timestamp, subscribed]
    );
  }
}
