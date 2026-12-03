import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MessageValidator from 'sns-validator';
import { loadConfig } from '@daja/config';
import type { Database } from '@daja/database';
import { SesFeedbackController } from './ses-feedback.controller.js';

const config = loadConfig(process.env);
const query = vi.fn();
const signatureCheck = vi.fn<MessageValidator['validate']>();
const controller = new SesFeedbackController(config, { query } as unknown as Database);
const origin = 'https://sns.' + config.SES_REGION + '.amazonaws.com';
const confirmation = {
  Type: 'SubscriptionConfirmation',
  MessageId: randomUUID(),
  Message: 'Confirm subscription',
  TopicArn: config.SES_FEEDBACK_TOPIC_ARN,
  Timestamp: new Date().toISOString(),
  SignatureVersion: '2',
  Signature: 'fixture',
  SigningCertURL: origin + '/SimpleNotificationService-fixture.pem',
  Token: 'fixture-token',
  SubscribeURL: origin + '/?Action=ConfirmSubscription'
};

describe('SES HTTPS subscription', () => {
  beforeEach(() => {
    signatureCheck.mockReset().mockImplementation((_message, cb) => cb(null));
    vi.spyOn(MessageValidator.prototype, 'validate').mockImplementation(signatureCheck);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    query.mockReset();
  });
  it('confirms a signed subscription against the configured SNS regional endpoint', async () => {
    await controller.receive(confirmation);
    const url = vi.mocked(fetch).mock.calls[0]?.[0];
    if (!(url instanceof URL)) throw new Error('Expected a regional SNS URL');
    expect(url.origin).toBe(origin);
    expect(url.searchParams.get('TopicArn')).toBe(config.SES_FEEDBACK_TOPIC_ARN);
    expect(url.searchParams.get('Token')).toBe(confirmation.Token);
    expect(query.mock.calls[0]?.[1]).toEqual([
      config.SES_FEEDBACK_TOPIC_ARN,
      confirmation.Timestamp,
      true
    ]);
  });
  it('retains SQS when SNS confirmation fails', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(controller.receive(confirmation)).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });
  it('rejects other topics and certificate origins before network access', async () => {
    for (const changed of [
      { TopicArn: config.SES_FEEDBACK_TOPIC_ARN + '-other' },
      { SigningCertURL: 'https://example.org/signing.pem' }
    ]) {
      await expect(controller.receive({ ...confirmation, ...changed })).rejects.toThrow();
    }
    expect(signatureCheck).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects an invalid signature before confirmation or database writes', async () => {
    signatureCheck.mockImplementationOnce((_message, cb) =>
      cb(new Error('The message signature is invalid.'))
    );
    await expect(controller.receive(confirmation)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
  it('re-enables SQS after an authenticated unsubscribe', async () => {
    await controller.receive({ ...confirmation, Type: 'UnsubscribeConfirmation' });
    expect(fetch).not.toHaveBeenCalled();
    expect(query.mock.calls[0]?.[1]).toEqual([
      config.SES_FEEDBACK_TOPIC_ARN,
      confirmation.Timestamp,
      false
    ]);
  });
});
