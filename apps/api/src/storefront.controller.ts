import { orderListVersion } from './supplier-wake.js';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { AppConfig } from '@daja/config';
import {
  StorefrontRepository,
  TransactionManager,
  type CustomerPrincipal,
  type Database,
  type DbClient
} from '@daja/database';
import type { Logger } from '@daja/observability';
import {
  AppError,
  requirePermission,
  ValidationFailedError,
  signJwt,
  verifyJwt
} from '@daja/security';
import { browserRequest } from './runtime/edge-ingress.js';
import {
  beginBrowserOAuth,
  beginBrowserPhone,
  readBrowserPhone,
  clearBrowserPhone,
  browserSessionStatus,
  storeBrowserTokens,
  validateBrowserOAuth
} from './runtime/browser-session.js';
import { parseWithSchema, uuidSchema } from '@daja/validation';
import { CustomerAuthService, serializeCustomerPrincipal } from './customer-auth.service.js';
import { requireStorefrontEmail, storefrontEmailError } from './storefront-email.js';
import { CustomerPasskeysService } from './customer-passkeys.service.js';
import {
  beginBrowserPasskey,
  consumeBrowserPasskey,
  clearBrowserSession
} from './runtime/browser-session.js';
import type { RegistrationResponseJSON, AuthenticationResponseJSON } from '@simplewebauthn/server';
import { EngravingService } from './engraving.service.js';
import { AuthService } from './auth.service.js';
import { DesktopGoogleOAuthService } from './desktop-google-oauth.service.js';
import { OrderEmailService } from './order-email.service.js';
import { PURCHASE_TERMS_VERSION, legalDocument } from './legal-policy-content.js';
import {
  checkoutCredentials,
  checkoutRequestHash,
  StorefrontCheckoutAttempt
} from './storefront-checkout-attempt.js';
import { WishlistAlertService } from './wishlist-alert.service.js';
import { ProductAlertService } from './product-alert.service.js';
import { canSendPolicyEmail } from './policy-change-email.js';
import { PrivacyService } from './privacy.service.js';
import { CatalogDeliveryService } from './catalog-delivery.service.js';
import { CONFIG, DATABASE, LOGGER } from './tokens.js';
import { resolveRequestContext } from './runtime/request-context.js';
import { contractBody } from './runtime/api-contract.js';
import { RealtimeGateway } from './realtime.gateway.js';
import { importRemoteImage } from './remote-media.service.js';
import { PromotionsService } from './promotions.service.js';
import { WhatsAppNotificationsService } from './whatsapp-notifications.service.js';
import { OrderWhatsAppService } from './order-whatsapp.service.js';
import { WhatsAppOtpService } from './whatsapp-otp.service.js';
import { PhoneOtpService } from './phone-otp.service.js';

const registerSchema = z.object({
  identity: z.string().trim().min(3).max(240),
  password: z
    .string()
    .min(8)
    .max(240)
    .regex(/^(?=.*[A-Z])(?=.*\d).+$/, 'Lozinka mora imati veliko slovo i broj.'),
  name: z.string().trim().min(1).max(240)
});

const loginSchema = z.object({
  identity: z.string().trim().min(3).max(240),
  password: z.string().min(1).max(240)
});
const phoneOtpStartSchema = z.object({
  phone: z
    .string()
    .trim()
    .regex(/^\+[1-9]\d{6,14}$/, 'Unesite broj u međunarodnom formatu.'),
  purpose: z.enum(['login', 'link', 'password']).optional(),
  channel: z.enum(['sms', 'whatsapp']).default('sms'),
  language: z.enum(['sr', 'en']).default('sr')
});
const phoneOtpVerifySchema = phoneOtpStartSchema
  .extend({
    firebaseIdToken: z.string().min(100).max(16384).optional(),
    code: z
      .string()
      .regex(/^\d{6}$/)
      .optional(),
    newPassword: z.string().min(8).max(240).optional(),
    challengeToken: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .refine(
    (value) =>
      value.channel === 'whatsapp' ? Boolean(value.code) : Boolean(value.firebaseIdToken),
    {
      message: 'Kod je istekao ili nije ispravan. Zatražite novi kod.'
    }
  );

const refreshSchema = z.object({ refreshToken: z.string().min(1) });
const passwordUpdateSchema = z.object({
  currentPassword: z.string().min(1).max(240).optional(),
  newPassword: z.string().min(8).max(240)
});
const passwordResetRequestSchema = z.object({
  email: z.string().trim().email().max(240)
});
const passwordResetSchema = z.object({
  token: z.string().trim().min(32).max(256),
  newPassword: z
    .string()
    .min(8)
    .max(240)
    .regex(/^(?=.*[A-Z])(?=.*\d).+$/, 'Lozinka mora imati veliko slovo i broj.')
});
const emailVerificationTokenSchema = z.string().trim().min(32).max(256);
const emailVerificationBodySchema = z.object({ token: emailVerificationTokenSchema });
const adminSessionSchema = z.object({ deviceId: z.string().uuid() });

const addressSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  icon: z.string().trim().min(1).max(80).optional(),
  name: z.string().trim().min(1).max(240),
  phone: z.string().trim().min(1).max(80),
  address: z.string().trim().min(1).max(500),
  city: z.string().trim().min(1).max(160),
  zip: z.string().trim().max(40).nullable().optional(),
  countryCode: z.string().trim().length(2).optional(),
  isDefault: z.boolean().optional()
});

const cartSchema = z.object({
  items: z.array(z.record(z.string(), z.unknown())).max(200)
});

const cartMergeSchema = cartSchema.extend({ mergeId: uuidSchema });
const cartPricesSchema = z.object({
  items: z
    .array(z.object({ productId: uuidSchema, variantId: uuidSchema.optional() }))
    .min(1)
    .max(200)
});

const wishlistSchema = z.object({
  item: z.record(z.string(), z.unknown())
});

// The compatibility route and the new checkout route share the same submission limit.
const storefrontOrderThrottle = {
  default: {
    limit: 5,
    ttl: 60_000,
    generateKey: (_context: unknown, tracker: string) =>
      createHash('sha256')
        .update('storefront-order:' + tracker)
        .digest('hex')
  }
};

const orderSchema = z.object({
  note: z.string().trim().max(200).optional(),
  customer: z.record(z.string(), z.unknown()),
  items: z.array(z.record(z.string(), z.unknown())).min(1).max(200),
  confirmCatalogPrice: z.literal(true).optional(),
  termsVersion: z.string().max(120).optional(),
  subtotal: z.coerce.number().min(0),
  discountAmount: z.coerce.number().min(0).default(0),
  shippingCost: z.coerce.number().min(0).default(0),
  finalTotal: z.coerce.number().min(0),
  promoCode: z.string().trim().min(1).max(80).nullable().optional(),
  shippingMethod: z.enum(['courier', 'pickup']),
  paymentMethod: z.enum(['cod', 'pickup']).default('cod')
});

const reviewSchema = z.object({
  userName: z.string().trim().min(1).max(160).optional(),
  rating: z.coerce.number().int().min(1).max(5),
  comment: z.string().trim().min(1).max(5000)
});

const newsletterSchema = z
  .object({
    deliveryChannel: z.enum(['email', 'sms', 'whatsapp']).default('email'),
    email: z.string().trim().max(254).email().optional(),
    managementToken: z.string().trim().min(24).max(160).optional(),
    source: z.string().trim().min(1).max(80).optional(),
    acceptedMarketing: z.literal(true),
    policyVersion: z.string().trim().min(1).max(120).optional()
  })
  .refine((value) => Boolean(value.email || value.managementToken), {
    message: 'Unesite email adresu ili koristite sačuvani kontakt.',
    path: ['email']
  });

const productAlertSchema = z.object({
  type: z.enum(['back_in_stock', 'price_change']),
  variantId: uuidSchema,
  deliveryChannel: z.enum(['email', 'sms', 'whatsapp']).default('email'),
  email: z.string().trim().email().max(240).optional(),
  phone: z
    .string()
    .trim()
    .regex(/^\+[1-9]\d{7,14}$/)
    .optional(),
  managementToken: z.string().trim().min(24).max(160).optional(),
  acceptedSmsMarketing: z.boolean().optional().default(false),
  policyVersion: z.string().trim().min(1).max(120).optional()
});
const productAlertStatusQuerySchema = z.object({
  variantId: uuidSchema,
  managementToken: z.string().trim().min(24).max(160).optional()
});
const productAlertUnsubscribeSchema = z.object({
  type: z.enum(['back_in_stock', 'price_change']).optional(),
  variantId: uuidSchema,
  managementToken: z.string().trim().min(24).max(160).optional()
});

const statusSchema = z.object({
  status: z.string().trim().min(1).max(80),
  expectedVersion: z
    .union([
      z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
      z.string().regex(/^[1-9]\d{0,18}$/)
    ])
    .transform(String)
    .optional()
});

const orderPageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,512}$/)
    .optional()
});
const adminOrderPageSchema = orderPageSchema.extend({
  orderNumber: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .transform((value) => value.toUpperCase())
    .optional(),
  status: z.string().trim().min(1).max(80).optional()
});
const orderCursorSchema = z.object({
  createdAt: z
    .string()
    .regex(/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
    .refine((value) => {
      const date = new Date(value);
      return (
        Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19)
      );
    }),
  id: uuidSchema,
  scope: z.string().length(64)
});

function orderPageInput(query: z.infer<typeof adminOrderPageSchema>, scopeParts: string[]) {
  const { cursor, ...filters } = query;
  const scope = createHash('sha256')
    .update(JSON.stringify([...scopeParts, filters.orderNumber ?? null, filters.status ?? null]))
    .digest('hex');
  let boundary: z.infer<typeof orderCursorSchema> | undefined;
  if (cursor) {
    try {
      const decoded = orderCursorSchema.parse(
        JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
      );
      if (decoded.scope === scope) boundary = decoded;
    } catch {
      /* A malformed cursor follows the same error path as a mismatched one. */
    }
    if (!boundary) throw new ValidationFailedError('Invalid order cursor');
  }
  return {
    options: { ...filters, cursor: boundary },
    encode: (next: { createdAt: string; id: string } | null) =>
      next ? Buffer.from(JSON.stringify({ ...next, scope })).toString('base64url') : null
  };
}

const promotionSchema = z.object({
  code: z.string().trim().min(1).max(80),
  items: z.array(z.record(z.string(), z.unknown())).min(1).max(200),
  shippingMethod: z.enum(['courier', 'pickup']).optional(),
  paymentMethod: z.enum(['cod', 'pickup']).optional()
});

const remoteImageSchema = z.object({
  url: z.string().url(),
  productName: z.string().trim().min(1).max(240),
  slug: z.string().trim().min(1).max(240).optional()
});

@Controller('customer-auth')
export class CustomerAuthController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(CustomerAuthService) private readonly auth: CustomerAuthService,
    @Inject(CustomerPasskeysService) private readonly passkeys: CustomerPasskeysService,
    @Inject(AuthService) private readonly staffAuth: AuthService,
    @Inject(DesktopGoogleOAuthService) private readonly desktopGoogle: DesktopGoogleOAuthService,
    @Inject(PhoneOtpService) private readonly phoneOtp: PhoneOtpService,
    @Inject(WhatsAppOtpService) private readonly whatsappOtp: WhatsAppOtpService,
    private readonly realtime: RealtimeGateway,
    @Inject(DATABASE) private readonly database: Database
  ) {}

  @Get('security-capabilities')
  securityCapabilities() {
    return {
      whatsappPhone: { available: this.whatsappOtp.available() },
      firebasePhone: this.phoneOtp.publicConfig(),
      googleOAuthBrowserState: true,
      browserSessions: this.config.BROWSER_SESSIONS_ENABLED,
      edgeGateway: true,
      passkeys: true
    };
  }

  @Get('browser-session')
  browserSession(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return browserSessionStatus(request, response, this.config);
  }

  @Post('register')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  async register(@Body() body: unknown) {
    const input = parseWithSchema(registerSchema, body);
    if (input.identity.includes('@')) await requireStorefrontEmail(input.identity);
    return this.auth.register({ organizationId: publicOrganizationId(this.config), ...input });
  }

  @Post('email-code/request')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  requestEmailCode(@Body() body: unknown) {
    const { email } = parseWithSchema(passwordResetRequestSchema, body);
    return this.auth.requestEmailCode(publicOrganizationId(this.config), email);
  }

  @Post('email-code/verify')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  verifyEmailCode(@Body() body: unknown) {
    const { email, code } = parseWithSchema(
      passwordResetRequestSchema.extend({ code: z.string().regex(/^\d{6}$/) }),
      body
    );
    return this.auth.verifyEmailCode(publicOrganizationId(this.config), email, code);
  }

  @Post('login')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  login(@Body() body: unknown) {
    const input = parseWithSchema(loginSchema, body);
    return this.auth.login({ organizationId: publicOrganizationId(this.config), ...input });
  }

  @Post('refresh')
  refresh(@Body() body: unknown) {
    return this.auth.refresh(parseWithSchema(refreshSchema, body));
  }

  @Post('logout')
  async logout(@Req() request: Request) {
    await this.auth.logout(bearerToken(request));
    return { ok: true };
  }

  @Post('password/reset-request')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  requestPasswordReset(@Body() body: unknown) {
    const input = parseWithSchema(passwordResetRequestSchema, body);
    return this.auth.requestPasswordReset({
      organizationId: publicOrganizationId(this.config),
      email: input.email
    });
  }

  @Post('password/reset')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async resetPassword(@Body() body: unknown) {
    await this.auth.resetPassword(parseWithSchema(passwordResetSchema, body));
    return { status: 'changed' as const };
  }

  @Get('me')
  async me(@Req() request: Request, @Query('include') include?: string) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const user = serializeCustomerPrincipal(customer);
    if (include !== 'profile') return { user };
    const [profile, staffCandidate] = await Promise.all([
      new StorefrontRepository(this.database.pool)
        .getCustomer({
          organizationId: customer.organizationId,
          customerId: customer.customerId
        })
        .catch(() => null),
      this.staffAuth.canCreateStorefrontStaffSession(customer).catch(() => undefined)
    ]);
    return { user, profile, staffCandidate };
  }

  @Post('password')
  async setPassword(@Req() request: Request, @Body() body: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const input = parseWithSchema(passwordUpdateSchema, body);
    return {
      user: serializeCustomerPrincipal(await this.auth.setPassword({ customer, ...input }))
    };
  }

  @Post('email/verification')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  async requestEmailVerification(@Req() request: Request) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    return this.auth.requestEmailVerification({
      organizationId: customer.organizationId,
      customerId: customer.customerId
    });
  }

  @Get('email/verify')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  async confirmEmailVerification(@Query('token') token: unknown) {
    return this.verifyEmailToken(parseWithSchema(emailVerificationTokenSchema, token));
  }

  @Post('email/verify')
  @contractBody(emailVerificationBodySchema)
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  async confirmEmailVerificationPost(@Body() body: unknown) {
    return this.verifyEmailToken(parseWithSchema(emailVerificationBodySchema, body).token);
  }

  private async verifyEmailToken(token: string) {
    const confirmed = await this.auth.confirmEmailVerification(token);
    this.realtime.publishCustomerEmailVerified({
      organizationId: confirmed.organizationId,
      customerId: confirmed.customerId
    });
    return { status: 'verified', email: confirmed.email };
  }

  @Post('admin/session')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  async adminSession(@Req() request: Request, @Body() body: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const input = parseWithSchema(adminSessionSchema, body);
    const result = await this.staffAuth.loginConfiguredStorefrontAdmin({
      customer,
      deviceId: input.deviceId,
      requestId: request.headers['x-request-id'] as string | undefined,
      correlationId: request.headers['x-correlation-id'] as string | undefined
    });
    return {
      accessToken: result.tokens.accessToken,
      tokenType: result.tokens.tokenType,
      expiresIn: result.tokens.expiresIn,
      user: {
        userId: result.principal.userId,
        email: result.principal.email,
        roles: result.principal.roles,
        permissions: result.principal.permissions
      }
    };
  }

  @Post('phone/start')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  async phoneStart(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response
  ) {
    const input = parseWithSchema(phoneOtpStartSchema, body);
    const purpose = input.purpose ?? 'login';
    const customer =
      purpose !== 'login' ? await this.auth.requireCustomer(bearerToken(request)) : undefined;
    if (purpose === 'password' && customer) {
      this.auth.assertPasswordSetupAllowed(customer);
      if (input.channel !== 'sms')
        throw new ValidationFailedError('Za dodavanje lozinke koristite SMS.');
    }
    const browserNonce = beginBrowserPhone(request, response);
    const otpInput = {
      ...(browserNonce ? { browserNonce } : {}),
      organizationId: customer?.organizationId ?? publicOrganizationId(this.config),
      phone: input.phone,
      purpose,
      ...(customer ? { customerId: customer.customerId } : {})
    };
    if (purpose === 'password')
      return this.phoneOtp.start({ ...otpInput, sessionId: customer!.sessionId! });
    return input.channel === 'whatsapp'
      ? this.whatsappOtp.start({ ...otpInput, purpose })
      : this.phoneOtp.start(otpInput);
  }

  @Post('phone/verify')
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  async phoneVerify(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response
  ) {
    const input = parseWithSchema(phoneOtpVerifySchema, body);
    const purpose = input.purpose ?? 'login';
    const customer =
      purpose !== 'login' ? await this.auth.requireCustomer(bearerToken(request)) : undefined;
    const organizationId = customer?.organizationId ?? publicOrganizationId(this.config);
    const browserNonce = readBrowserPhone(request);
    const otpInput = {
      ...(browserNonce ? { browserNonce } : {}),
      organizationId,
      phone: input.phone,
      purpose,
      challengeToken: input.challengeToken,
      ...(customer ? { customerId: customer.customerId } : {})
    };
    if (purpose === 'password') {
      this.auth.assertPasswordSetupAllowed(customer!);
      if (input.channel !== 'sms' || !input.newPassword) {
        throw new ValidationFailedError(
          'Za dodavanje lozinke unesite novu lozinku i potvrdite SMS kod.'
        );
      }
      await this.phoneOtp.verify({
        ...otpInput,
        sessionId: customer!.sessionId!,
        firebaseIdToken: input.firebaseIdToken!
      });
      if (browserNonce) clearBrowserPhone(response);
      return {
        status: 'verified' as const,
        user: serializeCustomerPrincipal(
          await this.auth.addPasswordWithVerifiedPhone({
            customer: customer!,
            phone: input.phone,
            newPassword: input.newPassword
          })
        )
      };
    }
    if (input.channel === 'whatsapp')
      await this.whatsappOtp.verify({ ...otpInput, purpose, code: input.code! });
    else await this.phoneOtp.verify({ ...otpInput, firebaseIdToken: input.firebaseIdToken! });
    if (browserNonce) clearBrowserPhone(response);

    if (customer) {
      return {
        status: 'verified' as const,
        user: serializeCustomerPrincipal(
          await this.auth.verifyPhoneForCustomer({ customer, phone: input.phone })
        )
      };
    }
    return this.auth.loginWithVerifiedPhone({ organizationId, phone: input.phone });
  }

  @Post('oauth/google/link/start')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async googleOauthLinkStart(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response
  ) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const input = parseWithSchema(
      z.object({
        browserState: z.string().regex(/^[a-f0-9]{64}$/),
        returnTo: z.string().url().max(4096).optional()
      }),
      body
    );
    return {
      url: this.auth.startGoogleLinkOAuth(
        customer,
        input.browserState,
        input.returnTo,
        beginBrowserOAuth(request, response)
      )
    };
  }

  @Get('oauth/google/start')
  googleOauthStart(
    @Req() request: Request,
    @Query('returnTo') returnTo: string | undefined,
    @Query('browserState') browserState: unknown,
    @Res() response: Response
  ) {
    const organizationId = publicOrganizationId(this.config);
    const url = this.auth.startGoogleOAuth(
      organizationId,
      parseWithSchema(z.string().regex(/^[a-f0-9]{64}$/), browserState),
      returnTo,
      beginBrowserOAuth(request, response)
    );
    response.redirect(url);
  }

  @Get('oauth/google/callback')
  async googleOauthCallback(
    @Req() request: Request,
    @Res() response: Response,
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined
  ) {
    if (await this.desktopGoogle.isDesktopGoogleCallback(state)) {
      response.redirect(
        await this.desktopGoogle.complete({
          state: state!,
          ...(code === undefined ? {} : { code }),
          ...(error === undefined ? {} : { error })
        })
      );
      return;
    }
    if (error || !code || !state) {
      response.redirect(this.auth.oauthErrorRedirect(state));
      return;
    }
    try {
      const statePayload = verifyJwt(state, this.config.JWT_ACCESS_SECRET, 'access');
      const cookieSession = typeof statePayload.webCookieNonce === 'string';
      if (cookieSession && !browserRequest(request)) {
        // Preserve Google's registered redirect URI while moving the browser
        // back onto the host that owns the HttpOnly nonce/session cookies.
        const callback = new URL(
          '/api/v1/customer-auth/oauth/google/callback',
          this.config.STOREFRONT_PUBLIC_BASE_URL
        );
        callback.search = new URLSearchParams({ code, state }).toString();
        response.setHeader('Cache-Control', 'no-store');
        response.setHeader('Referrer-Policy', 'no-referrer');
        response.redirect(303, callback.toString());
        return;
      }
      if (cookieSession) validateBrowserOAuth(request, response, statePayload.webCookieNonce);
      const tokens = await this.auth.loginWithGoogle({
        organizationId: publicOrganizationId(this.config),
        code,
        state
      });
      if (cookieSession) storeBrowserTokens(response, this.config, { ...tokens });
      response.redirect(this.auth.oauthSuccessRedirect(tokens, state, cookieSession));
    } catch {
      response.redirect(this.auth.oauthErrorRedirect(state));
    }
  }

  @Post('passkeys/register-challenge')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async passkeyRegisterChallenge(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response
  ) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const input = parseWithSchema(
      z.object({ name: z.string().trim().min(1).max(80).default('Moj passkey') }),
      body
    );
    this.passkeys.context(request.headers.origin);
    return this.passkeys.registerStart(
      customer,
      input.name,
      beginBrowserPasskey(request, response),
      request.headers.origin
    );
  }

  @Post('passkeys/register-verify')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async passkeyRegisterVerify(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response
  ) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const input = passkeyResponse(body);
    return this.passkeys.registerFinish(
      customer,
      input as RegistrationResponseJSON,
      consumeBrowserPasskey(request, response),
      request.headers.origin
    );
  }

  @Post('passkeys/login-challenge')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  passkeyLoginChallenge(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    this.passkeys.context(request.headers.origin);
    return this.passkeys.loginStart(
      publicOrganizationId(this.config),
      beginBrowserPasskey(request, response),
      request.headers.origin
    );
  }

  @Post('passkeys/login-verify')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  passkeyLoginVerify(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response
  ) {
    return this.passkeys.loginFinish(
      publicOrganizationId(this.config),
      passkeyResponse(body) as AuthenticationResponseJSON,
      consumeBrowserPasskey(request, response),
      request.headers.origin
    );
  }

  @Get('passkeys')
  async passkeyList(@Req() request: Request) {
    return this.passkeys.list(await this.auth.requireCustomer(bearerToken(request)));
  }

  @Delete('passkeys/:id')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async passkeyRemove(
    @Req() request: Request,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response
  ) {
    const result = await this.passkeys.remove(
      await this.auth.requireCustomer(bearerToken(request)),
      parseWithSchema(uuidSchema, id)
    );
    if (browserRequest(request)) clearBrowserSession(response);
    return result;
  }
}

@Controller('customers/me')
export class CustomerController {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CustomerAuthService) private readonly auth: CustomerAuthService,
    private readonly privacy: PrivacyService,
    @Inject(WishlistAlertService) private readonly wishlistAlerts: WishlistAlertService,
    @Inject(LOGGER) private readonly logger: Logger
  ) {}

  @Get()
  async getMe(@Req() request: Request) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    return new StorefrontRepository(this.database.pool).getCustomer({
      organizationId: customer.organizationId,
      customerId: customer.customerId
    });
  }

  @Patch()
  async patchMe(@Req() request: Request, @Body() body: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const input = parseWithSchema(
      z.object({
        displayName: z.string().trim().min(1).max(240).optional(),
        phone: z.string().trim().min(1).max(80).nullable().optional(),
        photoUrl: z.string().url().nullable().optional()
      }),
      body
    );
    return new StorefrontRepository(this.database.pool).updateCustomer({
      organizationId: customer.organizationId,
      customerId: customer.customerId,
      ...input
    });
  }

  @Get('addresses')
  async listAddresses(@Req() request: Request) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    return new StorefrontRepository(this.database.pool).listAddresses({
      organizationId: customer.organizationId,
      customerId: customer.customerId
    });
  }

  @Post('addresses')
  async createAddress(@Req() request: Request, @Body() body: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    return new StorefrontRepository(this.database.pool).createAddress({
      organizationId: customer.organizationId,
      customerId: customer.customerId,
      payload: parseWithSchema(addressSchema, body)
    });
  }

  @Patch('addresses/:id')
  async updateAddress(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    return new StorefrontRepository(this.database.pool).updateAddress({
      organizationId: customer.organizationId,
      customerId: customer.customerId,
      addressId: parseWithSchema(uuidSchema, id),
      payload: parseWithSchema(addressSchema.partial(), body)
    });
  }

  @Delete('addresses/:id')
  async deleteAddress(@Req() request: Request, @Param('id') id: string) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    await new StorefrontRepository(this.database.pool).deleteAddress({
      organizationId: customer.organizationId,
      customerId: customer.customerId,
      addressId: parseWithSchema(uuidSchema, id)
    });
    return { deleted: true };
  }

  @Get('cart')
  async getCart(@Req() request: Request) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    return new StorefrontRepository(this.database.pool).getCart({
      organizationId: customer.organizationId,
      customerId: customer.customerId
    });
  }

  @Put('cart')
  @contractBody(cartSchema)
  async putCart(@Req() request: Request, @Body() body: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const input = parseWithSchema(cartSchema, body);
    return new TransactionManager(this.database.pool, this.logger).run((client) =>
      new StorefrontRepository(client).writeCart({
        ...input,
        organizationId: customer.organizationId,
        customerId: customer.customerId
      })
    );
  }

  @Post('cart/merge')
  @contractBody(cartMergeSchema)
  async mergeCart(@Req() request: Request, @Body() body: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const input = parseWithSchema(cartMergeSchema, body);
    return new TransactionManager(this.database.pool, this.logger).run((client) =>
      new StorefrontRepository(client).writeCart({
        ...input,
        organizationId: customer.organizationId,
        customerId: customer.customerId
      })
    );
  }

  @Get('wishlist')
  async getWishlist(@Req() request: Request) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    return new StorefrontRepository(this.database.pool).listWishlist({
      organizationId: customer.organizationId,
      customerId: customer.customerId
    });
  }

  @Post('wishlist')
  async addWishlist(@Req() request: Request, @Body() body: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const input = parseWithSchema(wishlistSchema, body);
    return this.wishlistAlerts.add(customer, input.item);
  }

  @Delete('wishlist/:productId')
  async removeWishlist(@Req() request: Request, @Param('productId') productId: string) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    return this.wishlistAlerts.remove(customer, parseWithSchema(uuidSchema, productId));
  }
}

@Controller()
export class StorefrontOrdersController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CustomerAuthService) private readonly auth: CustomerAuthService,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly orderEmail: OrderEmailService,
    private readonly orderWhatsApp: OrderWhatsAppService,
    private readonly realtime: RealtimeGateway,
    private readonly promotions: PromotionsService,
    @Inject(EngravingService) private readonly engraving: EngravingService
  ) {}

  @Post('orders/cart-prices')
  @contractBody(cartPricesSchema)
  async cartPrices(@Body() body: unknown) {
    const { items } = parseWithSchema(cartPricesSchema, body);
    const prices = await this.promotions.cartUnitPrices(publicOrganizationId(this.config), items);
    return { prices };
  }

  @Post('orders')
  @Throttle(storefrontOrderThrottle)
  async createOrder(@Req() request: Request, @Body() body: unknown) {
    this.logger.info(
      { event: 'checkout.legacy_submission', requestId: request.headers['x-request-id'] },
      'Checkout used the legacy order endpoint'
    );
    const token = bearerToken(request);
    const customer = token
      ? await this.auth.authenticateAccessToken(token).catch(() => null)
      : null;
    const input = parseWithSchema(orderSchema, body);
    if (input.customer.email) {
      const invalid = await storefrontEmailError(input.customer.email);
      if (invalid) throw invalid;
    }
    const organizationId = publicOrganizationId(this.config);
    const order = await new TransactionManager(this.database.pool, this.logger).run((client) =>
      this.placeOrder(client, organizationId, customer, input)
    );
    this.publishOrderCreated(organizationId, order);
    return this.orderReceipt(order, organizationId, !customer);
  }

  @Post('orders/attempt')
  @contractBody(orderSchema)
  @Throttle(storefrontOrderThrottle)
  async createOrderAttempt(@Req() request: Request, @Body() body: unknown) {
    const credentials = checkoutCredentials(request);
    const organizationId = publicOrganizationId(this.config);
    const customer = await this.checkoutCustomer(request, organizationId);
    const input = parseWithSchema(orderSchema, body);
    // Resolve before acquiring a connection, but never reject the replay of a completed order.
    const emailError = await storefrontEmailError(input.customer.email);
    const requestHash = checkoutRequestHash(this.config.JWT_ACCESS_SECRET, {
      customer: input.customer,
      note: input.note ?? '',
      promoCode: input.promoCode?.toUpperCase() ?? null,
      shippingMethod: input.shippingMethod,
      paymentMethod: input.paymentMethod,
      items: input.items.map((item) => ({
        productId: item.productId ?? item.id ?? null,
        variantId: item.variantId ?? null,
        quantity: Number(item.qty ?? item.quantity ?? 1),
        engraving: item.engraving ?? null
      }))
    });
    const result = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const attempt = new StorefrontCheckoutAttempt(
          client,
          organizationId,
          credentials,
          customer?.customerId ?? null
        );
        if (!(await attempt.claim(requestHash))) {
          const receipt = await attempt.receipt(requestHash);
          if (!receipt)
            throw new AppError('CHECKOUT_ATTEMPT_UNAVAILABLE', 'Checkout attempt not ready', 409);
          return { ...receipt, created: false };
        }
        if (emailError) throw emailError;
        const order = await this.placeOrder(client, organizationId, customer, input);
        await attempt.finish(order.docId);
        return { order, guest: !customer, created: true };
      }
    );
    if (result.created) this.publishOrderCreated(organizationId, result.order);
    this.logger.info(
      {
        event: 'checkout.attempt',
        outcome: result.created ? 'created' : 'replayed',
        requestId: request.headers['x-request-id']
      },
      'Checkout attempt completed'
    );
    return this.orderReceipt(result.order, organizationId, result.guest);
  }

  @Get('orders/attempt')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  async recoverOrderAttempt(@Req() request: Request) {
    const credentials = checkoutCredentials(request);
    const organizationId = publicOrganizationId(this.config);
    const customer = await this.checkoutCustomer(request, organizationId);
    const attempt = new StorefrontCheckoutAttempt(
      this.database.pool,
      organizationId,
      credentials,
      customer?.customerId ?? null
    );
    const receipt = await attempt.receipt();
    return {
      order: receipt ? this.orderReceipt(receipt.order, organizationId, receipt.guest) : null
    };
  }

  private async checkoutCustomer(request: Request, organizationId: string) {
    const token = bearerToken(request);
    const customer = token ? await this.auth.authenticateAccessToken(token) : null;
    if (customer && customer.organizationId !== organizationId) {
      throw new AppError('CHECKOUT_ATTEMPT_ACCESS_DENIED', 'Checkout attempt access denied', 403);
    }
    return customer;
  }

  private async confirmSelectableBatteryStock(
    client: DbClient,
    organizationId: string,
    lines: Awaited<ReturnType<PromotionsService['priceCart']>>['lines']
  ) {
    const expected = new Map<string, number>();
    for (const line of lines) {
      const packaging = (
        line.attributes._catalog_import as
          | {
              packaging?: {
                schemaVersion?: number;
                quantity?: number;
                selectableQuantities?: number[];
              };
            }
          | undefined
      )?.packaging;
      if (
        packaging?.schemaVersion === 1 &&
        packaging.quantity === 1 &&
        packaging.selectableQuantities?.length === 2 &&
        packaging.selectableQuantities[0] === 1 &&
        packaging.selectableQuantities[1] === 5
      ) {
        expected.set(line.variantId, (expected.get(line.variantId) ?? 0) + line.quantity);
      }
    }
    if (!expected.size) return;
    const { rows } = await client.query<{ variant_id: string; quantity: number }>(
      'SELECT variant_id, SUM(quantity)::int AS quantity FROM inventory_balances WHERE organization_id=$1 AND variant_id=ANY($2::uuid[]) GROUP BY variant_id',
      [organizationId, [...expected.keys()]]
    );
    const stock = new Map(rows.map((row) => [row.variant_id, row.quantity]));
    if ([...expected].some(([variant, quantity]) => (stock.get(variant) ?? 0) < quantity)) {
      throw new AppError(
        'CHECKOUT_STOCK_CHANGED',
        'Nema dovoljno baterija na stanju za izabranu količinu.',
        409
      );
    }
  }

  private async placeOrder(
    client: DbClient,
    organizationId: string,
    customer: CustomerPrincipal | null,
    input: z.infer<typeof orderSchema>
  ) {
    if (input.termsVersion && input.termsVersion !== PURCHASE_TERMS_VERSION) {
      throw new AppError(
        'CHECKOUT_TERMS_CHANGED',
        'Uslovi kupovine su ažurirani. Osvežite stranicu i pročitajte važeće uslove pre slanja porudžbine.',
        409
      );
    }
    const cart = await this.promotions.priceCart(organizationId, input.items, client);
    if (input.confirmCatalogPrice) {
      if (
        cart.items.some((item, index) => {
          const expected = input.items[index]?.price;
          return (
            typeof expected !== 'number' ||
            !Number.isFinite(expected) ||
            expected < 0 ||
            amountMinor(expected) !== amountMinor(item.price)
          );
        })
      ) {
        throw new AppError(
          'CHECKOUT_PRICE_CHANGED',
          'Cena u korpi je promenjena. Proverite novi iznos i ponovo potvrdite porudžbinu.',
          409,
          { prices: cart.items.map((item) => item.price) }
        );
      }
      await this.confirmSelectableBatteryStock(client, organizationId, cart.lines);
    }
    const frozenItems = await this.engraving.freezeItems(
      organizationId,
      customer?.customerId ?? null,
      cart.items,
      client
    );
    const promotion = await this.promotions.resolve(
      {
        organizationId,
        customer,
        code: input.promoCode,
        items: cart.items,
        checkoutEmail: typeof input.customer.email === 'string' ? input.customer.email : '',
        shippingMethod: input.shippingMethod,
        paymentMethod: input.paymentMethod
      },
      client,
      true,
      cart.lines
    );
    const subtotalMinor = cart.subtotalMinor;
    const discountedSubtotalMinor = Math.max(0, subtotalMinor - promotion.discountAmountMinor);
    const shippingMinor =
      input.shippingMethod === 'pickup' ||
      promotion.freeShipping ||
      discountedSubtotalMinor >= amountMinor(this.config.STOREFRONT_FREE_SHIPPING_THRESHOLD_RSD)
        ? 0
        : amountMinor(this.config.STOREFRONT_SHIPPING_COST_RSD);
    const totalMinor = discountedSubtotalMinor + shippingMinor;
    if (!Number.isSafeInteger(totalMinor) || totalMinor > 2_147_483_647) {
      throw new ValidationFailedError('Iznos porudžbine je van dozvoljenog opsega.');
    }
    if (
      input.confirmCatalogPrice &&
      (amountMinor(input.finalTotal) !== totalMinor ||
        amountMinor(input.shippingCost) !== shippingMinor ||
        amountMinor(input.discountAmount) !== promotion.discountAmountMinor)
    ) {
      throw new AppError(
        'CHECKOUT_TOTAL_CHANGED',
        'Obračun porudžbine je promenjen. Proverite dostavu, popust i ukupan iznos, pa ponovo potvrdite porudžbinu.',
        409,
        {
          subtotal: subtotalMinor / 100,
          discountAmount: promotion.discountAmountMinor / 100,
          shippingCost: shippingMinor / 100,
          finalTotal: totalMinor / 100
        }
      );
    }
    const created = await new StorefrontRepository(client).createOrder(organizationId, {
      legalSnapshot: {
        version: PURCHASE_TERMS_VERSION,
        presentedVersion: input.termsVersion ?? null,
        recordedAt: new Date().toISOString(),
        documents: [legalDocument('terms'), legalDocument('withdrawal')]
      },
      customerId: customer?.customerId ?? null,
      customer: input.customer,
      ...(input.note !== undefined ? { note: input.note } : {}),
      items: frozenItems,
      subtotalAmount: subtotalMinor,
      discountAmount: promotion.discountAmountMinor,
      shippingAmount: shippingMinor,
      totalAmount: totalMinor,
      promoCode: promotion.code,
      shippingMethod: input.shippingMethod,
      paymentMethod: input.paymentMethod
    });
    await this.promotions.consume(
      {
        organizationId,
        resolution: promotion,
        customer,
        orderId: created.docId
      },
      client
    );
    await this.orderEmail.sendOrderCreated(created, client);
    await this.orderWhatsApp.enqueue(client, organizationId, created.docId);
    const { legalSnapshot: _legalSnapshot, ...receipt } = created;
    return receipt;
  }

  private publishOrderCreated(organizationId: string, order: { id: string; displayId: string }) {
    this.realtime.publish({
      organizationId,
      event: 'orders.created',
      payload: { orderId: order.id, displayId: order.displayId }
    });
  }

  private orderReceipt<T extends { docId: string }>(
    order: T,
    organizationId: string,
    guest: boolean
  ) {
    return {
      ...order,
      emailStatus: 'queued',
      ...(guest
        ? {
            claimToken: signJwt(
              {
                sub: order.docId,
                org: organizationId,
                typ: 'access',
                jti: randomUUID(),
                purpose: 'order-claim'
              },
              createHmac('sha256', this.config.JWT_ACCESS_SECRET)
                .update('order-claim')
                .digest('hex'),
              3600
            )
          }
        : {})
    };
  }

  @Post('orders/:id/claim')
  async claimOrder(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const input = parseWithSchema(z.object({ claimToken: z.string().min(1).max(8192) }), body);
    const proof = verifyJwt(
      input.claimToken,
      createHmac('sha256', this.config.JWT_ACCESS_SECRET).update('order-claim').digest('hex'),
      'access'
    );
    if (
      proof.purpose !== 'order-claim' ||
      proof.org !== customer.organizationId ||
      proof.sub !== id ||
      !customer.email
    )
      throw new ValidationFailedError('Povezivanje porudžbine nije dostupno.');
    const result = await this.database.pool.query(
      `UPDATE orders SET customer_id=$3, updated_at=now() WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL AND (customer_id IS NULL OR customer_id=$3) AND lower(customer_email)=lower($4) RETURNING id`,
      [customer.organizationId, id, customer.customerId, customer.email]
    );
    if (!result.rowCount) throw new ValidationFailedError('Povezivanje porudžbine nije dostupno.');
    return { linked: true };
  }

  @Post('promotions/validate')
  async validatePromotion(@Req() request: Request, @Body() body: unknown) {
    const token = bearerToken(request);
    const customer = token
      ? await this.auth.authenticateAccessToken(token).catch(() => null)
      : null;
    const input = parseWithSchema(promotionSchema, body);
    try {
      const promotion = await this.promotions.resolve({
        organizationId: customer?.organizationId ?? publicOrganizationId(this.config),
        customer,
        code: input.code,
        items: input.items,
        shippingMethod: input.shippingMethod,
        paymentMethod: input.paymentMethod
      });
      return { valid: true, ...promotion };
    } catch (error) {
      // A rejected promo code is an expected checkout result, not a failed
      // request. Keep actual infrastructure and programming failures visible.
      if (error instanceof ValidationFailedError) {
        return { valid: false, message: error.message };
      }
      throw error;
    }
  }

  @Get('orders/me')
  async myOrders(@Req() request: Request) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    return new StorefrontRepository(this.database.pool).listCustomerOrders({
      organizationId: customer.organizationId,
      customerId: customer.customerId,
      email: customer.email
    });
  }

  @Get('orders/me/page')
  async myOrderPage(@Req() request: Request, @Query() query: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const page = orderPageInput(parseWithSchema(orderPageSchema, query), [
      'customer',
      customer.organizationId,
      customer.customerId
    ]);
    const result = await new StorefrontRepository(this.database.pool).listCustomerOrderPage(
      customer.organizationId,
      customer.customerId,
      page.options
    );
    return { items: result.items, nextCursor: page.encode(result.next) };
  }

  @Get('orders/:id')
  async getOrder(@Req() request: Request, @Param('id') id: string) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const order = await new StorefrontRepository(this.database.pool).getOrder({
      organizationId: customer.organizationId,
      orderIdOrDisplayId: id,
      customerId: customer.customerId
    });
    if (order.customer?.email && customer.email && order.customer.email !== customer.email) {
      throw new ValidationFailedError('Order does not belong to customer');
    }
    return order;
  }

  @Get('admin/orders')
  adminOrders(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'orders.read');
    return new StorefrontRepository(this.database.pool).listAdminOrders(ctx.organizationId);
  }

  @Get('admin/orders/list-version')
  orderVersion(
    @Req() request: Request,
    @Query('suppliers') suppliers: string | undefined,
    @Res({ passthrough: true }) response: Response
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'orders.read');
    response.setHeader('Cache-Control', 'private, no-store');
    return { version: orderListVersion(ctx.organizationId, suppliers === '1') };
  }

  @Get('admin/orders/unread-count')
  async unreadOrderCount(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'orders.read');
    const { rows } = await this.database.pool.query<{ count: number }>(
      'SELECT count(*)::integer AS count FROM orders WHERE organization_id=$1 AND deleted_at IS NULL AND NOT is_read',
      [ctx.organizationId]
    );
    return { count: rows[0]!.count };
  }

  @Get('admin/orders/page')
  async adminOrderPage(@Req() request: Request, @Query() query: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'orders.read');
    const page = orderPageInput(parseWithSchema(adminOrderPageSchema, query), [
      'admin',
      ctx.organizationId
    ]);
    const result = await new StorefrontRepository(this.database.pool).listAdminOrderPage(
      ctx.organizationId,
      page.options
    );
    return { items: result.items, nextCursor: page.encode(result.next) };
  }

  @Get('admin/emails')
  async emailHealth(@Req() request: Request) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'privacy.manage');
    const canSendPolicy = await canSendPolicyEmail(
      this.database.pool,
      ctx.organizationId,
      ctx.userId
    );
    const [counts, deliveries, worker, outcomes] = await Promise.all([
      this.database.pool.query(
        `SELECT status, count(*)::int AS count,
        min(created_at) AS oldest_at, min(created_at) FILTER (WHERE priority = 0) AS oldest_security_at
        FROM email_deliveries WHERE organization_id = $1 GROUP BY status`,
        [ctx.organizationId]
      ),
      this.database.pool.query(
        `SELECT id, recipient, tag, status, attempts, created_at, available_at, expires_at,
        last_error, (can_retry AND (tag IS DISTINCT FROM 'privacy-policy-change' OR $2)) AS can_retry, feedback_type, feedback_at FROM email_delivery_status
        WHERE organization_id = $1 AND (status <> 'sent' OR feedback_type IN
          ('Complaint','Bounce','Reject','Rendering Failure','RenderingFailure','DeliveryDelay'))
        ORDER BY created_at DESC LIMIT 50`,
        [ctx.organizationId, canSendPolicy]
      ),
      this.database.pool.query<Record<string, unknown>>(
        'SELECT * FROM email_worker_health WHERE region = $1',
        [this.config.SES_REGION]
      ),
      this.database.pool.query(
        `SELECT feedback_type, count(*)::int AS count FROM email_delivery_status
        WHERE organization_id = $1 AND status = 'sent' GROUP BY feedback_type`,
        [ctx.organizationId]
      )
    ]);
    return {
      counts: counts.rows,
      deliveries: deliveries.rows,
      worker: worker.rows[0] ?? null,
      outcomes: outcomes.rows
    };
  }

  @Post('admin/emails/:id/retry')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async retryEmail(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'privacy.manage');
    return this.queueEmailRetry(ctx, id);
  }

  @Post('admin/orders/:orderId/emails/:id/retry')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async retryOrderEmail(
    @Req() request: Request,
    @Param('orderId') orderId: string,
    @Param('id') id: string
  ) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'orders.write');
    return this.queueEmailRetry(ctx, id, parseWithSchema(uuidSchema, orderId));
  }

  private async queueEmailRetry(
    ctx: ReturnType<typeof resolveRequestContext>,
    id: string,
    orderId?: string
  ) {
    const canSendPolicy =
      !orderId && (await canSendPolicyEmail(this.database.pool, ctx.organizationId, ctx.userId));
    const result = await this.database.pool.query(
      `UPDATE email_deliveries d SET status = 'pending', available_at = now(),
      last_error = NULL, locked_until = NULL WHERE d.id = $1 AND d.organization_id = $2
      AND (d.status = 'pending' OR (d.status = 'failed' AND d.retryable))
      AND (d.tag IS DISTINCT FROM 'privacy-policy-change' OR ($4 AND d.payload->>'policySendMode' = 'manual'))
      AND (d.ses_timeout_at IS NULL OR d.available_at <= now())
      AND ($3::uuid IS NULL OR (
        d.tag IN ('order-confirmation', 'new-order-notification', 'order-status-update')
        AND split_part(d.deduplication_key, ':', 1) IN ('order-created', 'order-status')
        AND split_part(d.deduplication_key, ':', 2) = $3::uuid::text
        AND EXISTS (SELECT 1 FROM orders o WHERE o.id = $3 AND o.organization_id = $2 AND o.deleted_at IS NULL)
      ))
      AND EXISTS (SELECT 1 FROM email_delivery_status v WHERE v.id = d.id AND v.can_retry) RETURNING d.id`,
      [parseWithSchema(uuidSchema, id), ctx.organizationId, orderId ?? null, canSendPolicy]
    );
    if (!result.rowCount)
      throw new ValidationFailedError(
        'Poruka se ne može ponoviti. Za istekao link zatražite novi email.'
      );
    this.logger.info({ deliveryId: id, userId: ctx.userId }, 'Administrator requested email retry');
    return { queued: true };
  }

  @Patch('admin/orders/:id/status')
  @contractBody(statusSchema)
  async updateStatus(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'orders.write');
    const input = parseWithSchema(statusSchema, body);
    if (input.expectedVersion === undefined)
      this.logger.info(
        { event: 'orders.status_legacy_submission', requestId: ctx.requestId },
        'Order status request omitted its version'
      );
    const order = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const updated = await new StorefrontRepository(client).updateOrderStatus({
          organizationId: ctx.organizationId,
          orderIdOrDisplayId: id,
          status: input.status,
          expectedVersion: input.expectedVersion,
          userId: ctx.userId
        });
        if (updated.statusChanged) await this.orderEmail.sendStatusUpdate(updated, client);
        return updated;
      }
    );
    if (order.statusChanged)
      this.realtime.publish({
        organizationId: ctx.organizationId,
        event: 'orders.updated',
        payload: { orderId: order.id, status: order.status }
      });
    return { ...order, emailStatus: order.statusChanged ? 'queued' : 'unchanged' };
  }

  @Patch('admin/orders/:id/read')
  async markRead(@Req() request: Request, @Param('id') id: string) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'orders.write');
    const order = await new StorefrontRepository(this.database.pool).markOrderRead({
      organizationId: ctx.organizationId,
      orderIdOrDisplayId: id
    });
    this.realtime.publish({
      organizationId: ctx.organizationId,
      event: 'orders.updated',
      payload: { orderId: order.id, isRead: true }
    });
    return order;
  }
}

@Controller()
export class StorefrontContentController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(CatalogDeliveryService) private readonly catalogDelivery: CatalogDeliveryService,
    @Inject(CustomerAuthService) private readonly auth: CustomerAuthService,
    private readonly productAlerts: ProductAlertService,
    @Inject(WishlistAlertService) private readonly wishlistAlerts: WishlistAlertService,
    @Inject(WhatsAppNotificationsService)
    private readonly whatsappAlerts: WhatsAppNotificationsService,
    private readonly privacy: PrivacyService,
    @Inject(LOGGER) private readonly logger: Logger
  ) {}

  @Get('products/:productId/reviews')
  listReviews(@Param('productId') productId: string) {
    return new StorefrontRepository(this.database.pool).listReviews(
      publicOrganizationId(this.config),
      parseWithSchema(uuidSchema, productId)
    );
  }

  @Post('products/:productId/reviews')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async addReview(
    @Req() request: Request,
    @Param('productId') productId: string,
    @Body() body: unknown
  ) {
    const token = bearerToken(request);
    const customer = token
      ? await this.auth.authenticateAccessToken(token).catch(() => null)
      : null;
    const input = parseWithSchema(reviewSchema, body);
    const organizationId = customer?.organizationId ?? publicOrganizationId(this.config);
    const review = await new StorefrontRepository(this.database.pool).addReview({
      organizationId,
      productId: parseWithSchema(uuidSchema, productId),
      customerId: customer?.customerId ?? null,
      userName: input.userName ?? customer?.displayName ?? 'Kupac',
      rating: input.rating,
      comment: input.comment
    });
    await this.catalogDelivery.refreshProductReviews(organizationId, review.productId);
    return review;
  }

  @Get('product-alerts/wishlist')
  async wishlistAlertStatus(@Req() request: Request) {
    return this.wishlistAlerts.status(await this.auth.requireCustomer(bearerToken(request)));
  }

  @Post('product-alerts/wishlist')
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  async subscribeWishlistAlerts(@Req() request: Request, @Body() body: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const input = parseWithSchema(
      z.object({
        channel: z.enum(['email', 'whatsapp']),
        language: z.enum(['sr', 'en']).default('sr'),
        policyVersion: z.string().trim().min(1).max(120).optional(),
        phone: z
          .string()
          .regex(/^\+381[1-9]\d{6,11}$/)
          .optional(),
        accepted: z.literal(true)
      }),
      body
    );
    return this.wishlistAlerts.enable(customer, input);
  }

  @Patch('product-alerts/wishlist/coupons')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async wishlistCouponConsent(@Req() request: Request, @Body() body: unknown) {
    const customer = await this.auth.requireCustomer(bearerToken(request));
    const { accepted } = parseWithSchema(z.object({ accepted: z.boolean() }), body);
    return this.wishlistAlerts.setCouponConsent(customer, accepted);
  }

  @Post('products/:productId/alerts')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async subscribeProductAlert(
    @Req() request: Request,
    @Param('productId') productId: string,
    @Body() body: unknown
  ) {
    const token = bearerToken(request);
    const customer = token
      ? await this.auth.authenticateAccessToken(token).catch(() => null)
      : null;
    const input = parseWithSchema(productAlertSchema, body);
    if (input.deliveryChannel === 'whatsapp') {
      throw new ValidationFailedError(
        'WhatsApp obaveštenja još nisu dostupna. Za sada izaberite Email.'
      );
    }
    const organizationId = publicOrganizationId(this.config);
    const owner =
      customer?.organizationId === organizationId &&
      !input.managementToken &&
      (!input.email || input.email.toLowerCase() === customer.email?.toLowerCase())
        ? customer
        : null;
    const email =
      input.deliveryChannel === 'email' ? (input.email ?? owner?.email ?? undefined) : undefined;
    if (input.deliveryChannel === 'email' && input.email) await requireStorefrontEmail(input.email);
    return this.productAlerts.subscribe({
      organizationId,
      productId: parseWithSchema(uuidSchema, productId),
      variantId: input.variantId,
      ...(owner?.customerId ? { customerId: owner.customerId } : {}),
      email,
      phone: input.deliveryChannel === 'sms' ? input.phone : undefined,
      managementToken: input.managementToken,
      deliveryChannel: input.deliveryChannel,
      acceptedSmsMarketing: input.acceptedSmsMarketing,
      policyVersion: input.policyVersion,
      type: input.type
    });
  }

  @Delete('products/:productId/alerts')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async unsubscribeProductAlert(
    @Req() request: Request,
    @Param('productId') productId: string,
    @Body() body: unknown
  ) {
    const token = bearerToken(request);
    const customer = token
      ? await this.auth.authenticateAccessToken(token).catch(() => null)
      : null;
    const input = parseWithSchema(productAlertUnsubscribeSchema, body);
    if (!input.type) {
      const organizationId = publicOrganizationId(this.config);
      const contact = input.managementToken
        ? await this.privacy.alertContactByToken(organizationId, input.managementToken)
        : null;
      const unsubscribed = await this.privacy.unsubscribeEmailAlerts({
        organizationId,
        ...(customer?.organizationId === organizationId ? { customerId: customer.customerId } : {}),
        email:
          customer?.organizationId === organizationId && customer.emailVerified
            ? customer.email
            : (contact?.email ?? null),
        productId: parseWithSchema(uuidSchema, productId),
        variantId: input.variantId,
        source: 'storefront'
      });
      return { ok: true, unsubscribed: unsubscribed > 0 };
    }
    const unsubscribed = await this.productAlerts.unsubscribe({
      organizationId: publicOrganizationId(this.config),
      productId: parseWithSchema(uuidSchema, productId),
      variantId: input.variantId,
      ...(customer?.customerId ? { customerId: customer.customerId } : {}),
      email: customer?.email,
      phone: customer?.phone,
      managementToken: input.managementToken,
      type: input.type
    });
    return { ok: true, unsubscribed };
  }

  @Post('products/:productId/alerts/status')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async productAlertStatus(
    @Req() request: Request,
    @Param('productId') productId: string,
    @Body() body: unknown
  ) {
    const input = parseWithSchema(productAlertStatusQuerySchema, body);
    const token = bearerToken(request);
    const customer = token
      ? await this.auth.authenticateAccessToken(token).catch(() => null)
      : null;
    const watch = { productId: parseWithSchema(uuidSchema, productId), variantId: input.variantId };
    const [status, whatsapp] = await Promise.all([
      this.productAlerts.activeTypes({
        organizationId: publicOrganizationId(this.config),
        ...watch,
        ...(customer?.customerId ? { customerId: customer.customerId } : {}),
        email: customer?.email,
        phone: customer?.phone,
        managementToken: input.managementToken
      }),
      customer ? this.whatsappAlerts.accountAlerts(customer, watch) : []
    ]);
    return {
      ...status,
      whatsappTypes: [...new Set(whatsapp.map((alert) => alert.type))],
      whatsappWatchCode: whatsapp.find((alert) => alert.type === 'price_change')?.watchCode ?? null
    };
  }

  @Post('newsletter/welcome-account')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  async requestWelcomeAccount(@Body() body: unknown) {
    const input = parseWithSchema(
      passwordResetRequestSchema.extend({
        browserKey: z.string().uuid(),
        firstName: z.string().trim().min(1).max(100),
        lastName: z.string().trim().min(1).max(100),
        acceptedMarketing: z.literal(true)
      }),
      body
    );
    await requireStorefrontEmail(input.email);
    await this.privacy.subscribeNewsletter({
      organizationId: publicOrganizationId(this.config),
      email: input.email,
      source: 'welcome_account',
      signup: { firstName: input.firstName, lastName: input.lastName, browserKey: input.browserKey }
    });
    return { status: 'queued' };
  }

  @Post('newsletter/welcome-account/confirm')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async confirmWelcomeAccount(@Req() request: Request, @Body() body: unknown) {
    const { token, ...proof } = parseWithSchema(
      z
        .object({
          token: z.string().min(24).max(160),
          email: passwordResetRequestSchema.shape.email.optional(),
          browserKey: z.string().uuid().optional()
        })
        .refine((value) => Boolean(value.browserKey || value.email)),
      body
    );
    const organizationId = publicOrganizationId(this.config);
    const accessToken = bearerToken(request);
    const signedIn = accessToken
      ? await this.auth.authenticateAccessToken(accessToken).catch(() => null)
      : null;
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const subscriber = await this.privacy.confirmNewsletter(organizationId, token, client, proof);
      const session = await this.auth.completeWelcomeSignup(
        client,
        organizationId,
        subscriber,
        signedIn
      );
      if (!session)
        throw new AppError(
          'WELCOME_SIGN_IN_REQUIRED',
          'Prijavite se na postojeći nalog da završite potvrdu.',
          409
        );
      const code = await this.privacy.welcomeCodeFor(
        {
          organizationId,
          email: subscriber.email,
          customerId: session.user.id
        },
        client
      );
      return { ...session, kodDobrodoslice: code };
    });
  }

  @Post('newsletter/subscribe')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  async subscribe(@Req() request: Request, @Body() body: unknown) {
    const input = parseWithSchema(newsletterSchema, body);
    if (input.deliveryChannel !== 'email') {
      throw new ValidationFailedError(
        input.deliveryChannel === 'whatsapp'
          ? 'WhatsApp obaveštenja još nisu dostupna. Za sada izaberite Email.'
          : 'SMS obaveštenja još nisu dostupna. Za sada izaberite Email.'
      );
    }
    const organizationId = publicOrganizationId(this.config);
    const token = bearerToken(request);
    const customer = token
      ? await this.auth.authenticateAccessToken(token).catch(() => null)
      : null;
    const alertContact = input.managementToken
      ? await this.privacy.alertContactByToken(organizationId, input.managementToken)
      : null;
    const email = input.email ?? alertContact?.email ?? customer?.email;
    if (!email) throw new ValidationFailedError('Email adresa nije dostupna.');
    if (input.email) await requireStorefrontEmail(input.email);
    return this.privacy.subscribeNewsletter({
      organizationId,
      email,
      source: input.source ?? 'site',
      ...(customer?.email?.toLowerCase() === email.toLowerCase()
        ? { customerId: customer.customerId }
        : {})
    });
  }

  @Post('newsletter/email-verification')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  sendNewsletterVerification(@Body() body: unknown) {
    const { email } = parseWithSchema(
      z.object({ email: z.string().trim().max(254).email() }),
      body
    );
    return this.privacy.sendNewsletterVerification(publicOrganizationId(this.config), email);
  }

  @Post('product-alerts/confirm')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async confirmProductAlert(@Body() body: unknown) {
    const { token } = parseWithSchema(z.object({ token: z.string().min(24).max(160) }), body);
    return this.productAlerts.confirm(token);
  }

  @Post('newsletter/confirm')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async confirmNewsletter(@Body() body: unknown) {
    const { token } = parseWithSchema(z.object({ token: z.string().min(24).max(160) }), body);
    const organizationId = publicOrganizationId(this.config);
    const result = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const subscriber = await this.privacy.confirmNewsletter(organizationId, token, client);
        const code = await this.privacy.welcomeCodeFor(
          { organizationId, email: subscriber.email },
          client
        );
        return {
          status: 'confirmed',
          active: true,
          ...(code ? { kodDobrodoslice: code } : {})
        };
      }
    );
    return result;
  }
}

@Controller('media')
export class StorefrontMediaController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database
  ) {}

  @Post('remote-image')
  async remoteImage(@Req() request: Request, @Body() body: unknown) {
    const ctx = resolveRequestContext(request);
    requirePermission(ctx, 'media.upload');
    const input = parseWithSchema(remoteImageSchema, body);
    const imported = await importRemoteImage({
      config: this.config,
      database: this.database,
      organizationId: ctx.organizationId,
      sourceUrl: input.url
    });
    return {
      success: true,
      ...imported,
      url: imported.publicUrl,
      storagePath: imported.storageKey,
      results: [
        {
          mediaId: imported.mediaId,
          url: imported.publicUrl,
          mainImageUrl: imported.mainImageUrl,
          thumbnailUrl: imported.thumbnailUrl,
          storagePath: imported.storageKey
        }
      ]
    };
  }
}

const webauthnBase64 = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .regex(/^[A-Za-z0-9_-]+$/);

function passkeyResponse(body: unknown) {
  const input = parseWithSchema(
    z.object({
      credential: z.object({
        id: webauthnBase64(1400),
        rawId: webauthnBase64(1400),
        type: z.literal('public-key'),
        authenticatorAttachment: z.enum(['platform', 'cross-platform']).nullable().optional(),
        clientExtensionResults: z
          .object({ credProps: z.object({ rk: z.boolean().optional() }).optional() })
          .default({}),
        response: z.object({
          clientDataJSON: webauthnBase64(16_384),
          attestationObject: webauthnBase64(32_768).optional(),
          authenticatorData: webauthnBase64(8192).optional(),
          signature: webauthnBase64(8192).optional(),
          userHandle: webauthnBase64(128).nullable().optional(),
          transports: z
            .array(z.enum(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']))
            .max(10)
            .optional(),
          publicKey: webauthnBase64(8192).optional(),
          publicKeyAlgorithm: z.number().int().optional()
        })
      })
    }),
    body
  ).credential;
  if (input.id !== input.rawId) throw new ValidationFailedError('Neispravan passkey odgovor.');
  try {
    const client = JSON.parse(
      Buffer.from(input.response.clientDataJSON, 'base64url').toString('utf8')
    ) as Record<string, unknown>;
    if (
      !client ||
      typeof client !== 'object' ||
      client.crossOrigin === true ||
      client.topOrigin !== undefined
    )
      throw new Error();
  } catch {
    throw new ValidationFailedError('Neispravan passkey odgovor.');
  }
  return input;
}

function publicOrganizationId(config: AppConfig): string {
  if (!config.PUBLIC_ORGANIZATION_ID) {
    throw new ValidationFailedError('PUBLIC_ORGANIZATION_ID is required for storefront routes');
  }
  return config.PUBLIC_ORGANIZATION_ID;
}

function bearerToken(request: Request): string | undefined {
  const authorization = request.headers.authorization;
  return authorization?.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length).trim()
    : undefined;
}

function amountMinor(value: number): number {
  return Math.max(0, Math.round(value * 100));
}
