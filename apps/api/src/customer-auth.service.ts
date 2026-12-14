import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { Inject, Injectable } from '@nestjs/common';
import { argon2id, hash, verify } from './password-work.js';
import type { AppConfig } from '@daja/config';
import {
  localEmailQueue,
  StorefrontRepository,
  TransactionManager,
  type CustomerPrincipal,
  type Database
} from '@daja/database';
import type { Logger } from '@daja/observability';
import {
  AuthenticationRequiredError,
  InvalidCredentialsError,
  InvalidTokenError,
  ResourceConflictError,
  sha256Hex,
  signJwt,
  ValidationFailedError,
  verifyJwt
} from '@daja/security';
import { CONFIG, DATABASE, LOGGER } from './tokens.js';
import { NovostiEmailService } from './novosti-email.service.js';
import { consumeLoginAttempt } from './login-attempts.js';
import { requireStorefrontEmail } from './storefront-email.js';

export interface CustomerTokenPair {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  refreshExpiresIn: number;
}

@Injectable()
export class CustomerAuthService {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(NovostiEmailService) private readonly email: NovostiEmailService
  ) {}

  async requestEmailVerification(input: { organizationId: string; customerId: string }) {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const verification = await new StorefrontRepository(client).createCustomerEmailVerification({
        organizationId: input.organizationId,
        customerId: input.customerId,
        tokenHash,
        expiresAt
      });
      if (verification.alreadyVerified) return { status: 'already_verified' as const };
      const suppressed = await client.query('SELECT 1 FROM email_suppressions WHERE email = $1', [
        verification.email.trim().toLowerCase()
      ]);
      if (suppressed.rowCount) {
        throw new ValidationFailedError(
          'Dostava na ovu email adresu je blokirana. Proverite adresu ili se obratite podršci.'
        );
      }
      if (verification.queued === false) return { status: 'queued' as const };

      const verificationUrl = new URL('/verify-email', this.config.STOREFRONT_PUBLIC_BASE_URL);
      verificationUrl.searchParams.set('token', token);
      await this.email.posaljiPotvrduEmailAdrese(
        {
          recipient: verification.email,
          verificationUrl: verificationUrl.toString(),
          tokenHash,
          expiresAt
        },
        client
      );
      return { status: 'queued' as const };
    });
  }

  async confirmEmailVerification(token: string) {
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const repo = new StorefrontRepository(client);
      const tokenHash = sha256Hex(token);
      const pending = await client.query<{ organization_id: string; customer_id: string }>(
        `SELECT t.organization_id, t.customer_id FROM customer_email_verification_tokens t
         JOIN customers c ON c.id=t.customer_id AND c.organization_id=t.organization_id
         WHERE t.token_hash=$1 AND (t.used_at IS NOT NULL OR t.expires_at>now())
           AND NOT c.email_verified AND EXISTS (
             SELECT 1 FROM customer_identities ci WHERE ci.organization_id=c.organization_id
               AND ci.customer_id=c.id AND ci.provider='google' AND ci.active
           ) FOR UPDATE OF c`,
        [tokenHash]
      );
      const customer = pending.rows[0];
      if (customer) {
        await repo.invalidateUnverifiedCustomerCredentials(
          customer.organization_id,
          customer.customer_id
        );
      }
      return repo.confirmCustomerEmailVerification(tokenHash);
    });
  }

  async requestPasswordReset(input: { organizationId: string; email: string }) {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const reset = await new StorefrontRepository(client).createCustomerPasswordReset({
        organizationId: input.organizationId,
        email: input.email.trim().toLowerCase(),
        tokenHash,
        expiresAt
      });

      if (!reset) return { status: 'queued' as const };

      const resetUrl = new URL('/reset-password', this.config.STOREFRONT_PUBLIC_BASE_URL);
      resetUrl.searchParams.set('token', token);
      await this.email.posaljiLinkZaPromenuLozinke(
        {
          recipient: reset.email,
          resetUrl: resetUrl.toString(),
          tokenHash,
          expiresAt
        },
        client
      );
      return { status: 'queued' as const };
    });
  }

  async resetPassword(input: { token: string; newPassword: string }): Promise<void> {
    const passwordHash = await hash(input.newPassword, { type: argon2id });
    await new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const repo = new StorefrontRepository(client);
      const reset = await repo.consumeCustomerPasswordReset(sha256Hex(input.token));
      await repo.lockCustomerForAuthentication(reset.organizationId, reset.customerId);
      await client.query(
        'DELETE FROM webauthn_credentials WHERE organization_id=$1 AND customer_id=$2',
        [reset.organizationId, reset.customerId]
      );
      await client.query(
        `UPDATE customer_identities SET active=false, updated_at=now()
        WHERE organization_id=$1 AND customer_id=$2 AND provider='password'`,
        [reset.organizationId, reset.customerId]
      );
      await repo.savePasswordIdentity({
        organizationId: reset.organizationId,
        customerId: reset.customerId,
        email: reset.email,
        phone: reset.phone,
        passwordHash
      });
      // Consuming the single-use email reset token proves control of that email.
      // Replace any phone left by an unverified, historically auto-linked account.
      await client.query(
        `UPDATE customers SET email_verified = true,
           phone = CASE WHEN NOT email_verified AND EXISTS (
             SELECT 1 FROM customer_identities ci WHERE ci.organization_id = customers.organization_id
               AND ci.customer_id = customers.id AND ci.provider = 'google' AND ci.active
           ) THEN NULL ELSE phone END,
           phone_verified = CASE WHEN NOT email_verified THEN false ELSE phone_verified END,
           updated_at = now(), version = version + 1
         WHERE organization_id = $1 AND id = $2`,
        [reset.organizationId, reset.customerId]
      );
      await repo.revokeCustomerSessions(reset.organizationId, reset.customerId, 'password_reset');
    });
  }

  async register(input: {
    organizationId: string;
    identity: string;
    password: string;
    name: string;
  }) {
    if (input.identity.includes('@')) await requireStorefrontEmail(input.identity);
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const repo = new StorefrontRepository(client);
      const principal = await repo
        .createPasswordCustomer({
          organizationId: input.organizationId,
          email: input.identity.includes('@') ? input.identity : null,
          phone: input.identity.includes('@') ? null : input.identity,
          displayName: input.name,
          passwordHash: await hash(input.password, { type: argon2id })
        })
        .catch((error: unknown) => {
          if (
            error &&
            typeof error === 'object' &&
            'code' in error &&
            error.code === '23505' &&
            'constraint' in error
          ) {
            if (error.constraint === 'customers_org_email_uq') {
              throw new ResourceConflictError(
                'Ovaj email je već registrovan. Prijavite se ili obnovite lozinku.'
              );
            }
            if (error.constraint === 'customers_org_phone_uq') {
              throw new ResourceConflictError(
                'Ovaj broj telefona je već povezan sa drugim nalogom.'
              );
            }
          }
          throw error;
        });
      const session = await this.createSession(
        repo,
        principal.organizationId,
        principal.customerId
      );
      if (principal.email) {
        const verificationToken = randomBytes(32).toString('base64url');
        const tokenHash = sha256Hex(verificationToken);
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
        const verification = await repo.createCustomerEmailVerification({
          organizationId: principal.organizationId,
          customerId: principal.customerId,
          tokenHash,
          expiresAt
        });
        if (!verification.alreadyVerified && verification.queued !== false) {
          const url = new URL('/verify-email', this.config.STOREFRONT_PUBLIC_BASE_URL);
          url.searchParams.set('token', verificationToken);
          await this.email.posaljiPotvrduEmailAdrese(
            {
              recipient: verification.email,
              verificationUrl: url.toString(),
              tokenHash,
              expiresAt
            },
            client
          );
        }
      }
      const hydrated = await repo.buildCustomerPrincipal({
        organizationId: principal.organizationId,
        customerId: principal.customerId,
        sessionFamilyId: session.familyId,
        sessionId: session.id
      });
      return {
        user: serializeCustomerPrincipal(hydrated),
        ...this.issueTokenPair(hydrated, session.refreshToken)
      };
    });
  }

  async completeWelcomeSignup(
    client: pg.PoolClient,
    organizationId: string,
    subscriber: {
      email: string;
      signup_first_name: string | null;
      signup_last_name: string | null;
      signup_customer_id: string | null;
    },
    signedIn: CustomerPrincipal | null
  ) {
    const { email, signup_first_name: firstName, signup_last_name: lastName } = subscriber;
    if (!firstName || !lastName) throw new InvalidTokenError();
    let id = subscriber.signup_customer_id;
    if (!id) {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO customers (organization_id, email, display_name, first_name, last_name, email_verified)
         VALUES ($1,$2,$3,$4,$5,true) ON CONFLICT DO NOTHING RETURNING id`,
        [organizationId, email, firstName + ' ' + lastName, firstName, lastName]
      );
      id = inserted.rows[0]?.id ?? null;
    }
    const existing = await client.query<{ id: string; email_verified: boolean }>(
      `SELECT id, email_verified FROM customers WHERE organization_id=$1 AND normalized_email=lower($2)
       AND active AND deleted_at IS NULL FOR UPDATE`,
      [organizationId, email]
    );
    const account = existing.rows[0];
    if (!account || (id && account.id !== id)) {
      throw new ValidationFailedError(
        'Nalog više nije dostupan. Zatražite novi link ili kontaktirajte podršku.'
      );
    }
    if (!account.email_verified || !id) {
      // An unverified address or a record created after the invitation is not enough to claim an existing account.
      if (signedIn?.customerId !== account.id || signedIn.organizationId !== organizationId)
        return null;
      const repo = new StorefrontRepository(client);
      await this.lockAuthenticatedCustomer(repo, signedIn);
      if (!account.email_verified) {
        if (signedIn.googleLinked) {
          if (signedIn.authMethod !== 'google') return null;
          await repo.invalidateUnverifiedCustomerCredentials(organizationId, account.id);
        }
        await client.query(
          'UPDATE customers SET email_verified=true, updated_at=now(), version=version+1 WHERE id=$1',
          [account.id]
        );
      }
    }
    return this.completeEmailLogin(client, organizationId, account.id);
  }

  private emailCodeVerifier(nonce: string, code: string) {
    return createHmac('sha256', this.config.JWT_ACCESS_SECRET)
      .update('customer-email-login:' + nonce + ':' + code)
      .digest('hex');
  }

  async requestEmailCode(organizationId: string, address: string) {
    const email = address.trim().toLowerCase();
    await consumeLoginAttempt(this.config, 'email-send:' + organizationId + ':' + sha256Hex(email));
    const queued = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const code = randomInt(1_000_000).toString().padStart(6, '0');
        const nonce = randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + 10 * 60_000);
        const saved = await client.query(
          `INSERT INTO customer_email_login_codes (customer_id,email,verifier,delivery_hash,expires_at)
         SELECT id,$2,$3,$4,$5 FROM customers WHERE organization_id=$1 AND normalized_email=$2
           AND active AND email_verified AND deleted_at IS NULL
         ON CONFLICT (customer_id) DO UPDATE SET email=EXCLUDED.email, verifier=EXCLUDED.verifier,
           delivery_hash=EXCLUDED.delivery_hash, issued_at=now(), expires_at=EXCLUDED.expires_at, attempts=0
         WHERE customer_email_login_codes.issued_at <= now() - interval '1 minute' RETURNING customer_id`,
          [organizationId, email, this.emailCodeVerifier(nonce, code), nonce, expiresAt]
        );
        if (saved.rowCount)
          await this.email.sendLoginCode(
            { recipient: email, code, tokenHash: nonce, expiresAt },
            client
          );
        return Boolean(saved.rowCount);
      }
    );
    if (queued) localEmailQueue.emit('ready');
    return { status: 'queued' };
  }

  async verifyEmailCode(organizationId: string, address: string, code: string) {
    const email = address.trim().toLowerCase();
    const session = await new TransactionManager(this.database.pool, this.logger).run(
      async (client) => {
        const found = await client.query<{
          customer_id: string;
          verifier: string;
          delivery_hash: string;
        }>(
          `SELECT t.customer_id, t.verifier, t.delivery_hash FROM customer_email_login_codes t
         JOIN customers c ON c.id=t.customer_id WHERE c.organization_id=$1 AND c.normalized_email=$2
         AND t.email=$2 AND c.active AND c.email_verified AND c.deleted_at IS NULL
         AND t.expires_at>now() AND t.attempts<5 FOR UPDATE OF c,t`,
          [organizationId, email]
        );
        const row = found.rows[0];
        if (!row) return null;
        if (
          !timingSafeEqual(
            Buffer.from(row.verifier, 'hex'),
            Buffer.from(this.emailCodeVerifier(row.delivery_hash, code), 'hex')
          )
        ) {
          await client.query(
            'UPDATE customer_email_login_codes SET attempts=attempts+1 WHERE customer_id=$1',
            [row.customer_id]
          );
          return null;
        }
        await client.query('DELETE FROM customer_email_login_codes WHERE customer_id=$1', [
          row.customer_id
        ]);
        return this.completeEmailLogin(client, organizationId, row.customer_id);
      }
    );
    if (!session)
      throw new ValidationFailedError('Kod nije ispravan ili je istekao. Zatražite novi kod.');
    return session;
  }

  private async completeEmailLogin(
    client: pg.PoolClient,
    organizationId: string,
    customerId: string
  ) {
    const repo = new StorefrontRepository(client);
    const session = await this.createSession(repo, organizationId, customerId, 'email');
    const principal = await repo.buildCustomerPrincipal({
      organizationId,
      customerId,
      sessionFamilyId: session.familyId,
      sessionId: session.id
    });
    return {
      user: serializeCustomerPrincipal({ ...principal, authMethod: 'email' }),
      ...this.issueTokenPair(principal, session.refreshToken)
    };
  }

  async login(input: { organizationId: string; identity: string; password: string }) {
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const repo = new StorefrontRepository(client);
      const customer = await repo.findPasswordCustomerForLogin({
        organizationId: input.organizationId,
        identity: input.identity
      });
      if (!customer?.active) throw new InvalidCredentialsError();
      await consumeLoginAttempt(this.config, `customer:${customer.organizationId}:${customer.id}`);
      if (!(await verify(customer.passwordHash, input.password))) {
        throw new InvalidCredentialsError();
      }
      const session = await this.createSession(repo, customer.organizationId, customer.id);
      const principal = await repo.buildCustomerPrincipal({
        organizationId: customer.organizationId,
        customerId: customer.id,
        sessionFamilyId: session.familyId,
        sessionId: session.id
      });
      return {
        user: serializeCustomerPrincipal(principal),
        ...this.issueTokenPair(principal, session.refreshToken)
      };
    });
  }

  async loginWithVerifiedPhone(input: { organizationId: string; phone: string }) {
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const repo = new StorefrontRepository(client);
      const customer = await repo.findCustomerByVerifiedPhone(input);
      if (!customer) {
        // Do not reveal whether this number belongs to an account.
        throw new InvalidCredentialsError();
      }
      const session = await this.createSession(repo, customer.organizationId, customer.id, 'phone');
      const principal = await repo.buildCustomerPrincipal({
        organizationId: customer.organizationId,
        customerId: customer.id,
        sessionFamilyId: session.familyId,
        sessionId: session.id
      });
      return {
        user: serializeCustomerPrincipal(principal),
        ...this.issueTokenPair(principal, session.refreshToken)
      };
    });
  }

  async verifyPhoneForCustomer(input: { customer: CustomerPrincipal; phone: string }) {
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const repo = new StorefrontRepository(client);
      await this.lockAuthenticatedCustomer(repo, input.customer);
      await repo.verifyCustomerPhone({
        organizationId: input.customer.organizationId,
        customerId: input.customer.customerId,
        phone: input.phone
      });
      return repo.buildCustomerPrincipal({
        organizationId: input.customer.organizationId,
        customerId: input.customer.customerId,
        sessionFamilyId: input.customer.sessionFamilyId,
        ...(input.customer.sessionId ? { sessionId: input.customer.sessionId } : {})
      });
    });
  }

  assertPasswordSetupAllowed(customer: CustomerPrincipal): void {
    const age = Math.floor(Date.now() / 1000) - Number(customer.authenticatedAt ?? 0);
    if (
      customer.googleLinked &&
      (customer.authMethod !== 'google' || !customer.sessionId || age < 0 || age > 600)
    ) {
      throw new ValidationFailedError(
        'Prijavite se ponovo preko Google-a i pokrenite dodavanje lozinke u roku od 10 minuta.'
      );
    }
    if (!customer.sessionId || age < 0 || age > 600) {
      throw new ValidationFailedError(
        'Prijavite se ponovo i pokrenite dodavanje lozinke u roku od 10 minuta.'
      );
    }
    if (!customer.email || !customer.emailVerified) {
      throw new ValidationFailedError('Potvrdite email adresu pre dodavanja lozinke.');
    }
    if (customer.hasPassword) {
      throw new ValidationFailedError('Lozinka već postoji. Za promenu unesite trenutnu lozinku.');
    }
  }

  async addPasswordWithVerifiedPhone(input: {
    customer: CustomerPrincipal;
    phone: string;
    newPassword: string;
  }) {
    this.assertPasswordSetupAllowed(input.customer);
    const passwordHash = await hash(input.newPassword, { type: argon2id });
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const repo = new StorefrontRepository(client);
      await this.lockAuthenticatedCustomer(repo, input.customer);
      const { organizationId, customerId, sessionFamilyId, sessionId } = input.customer;
      const scope = { organizationId, customerId, sessionFamilyId, sessionId: sessionId! };
      const current = await repo.buildCustomerPrincipal(scope);
      this.assertPasswordSetupAllowed({ ...input.customer, ...current });
      await repo.verifyCustomerPhone({ organizationId, customerId, phone: input.phone });
      await repo.savePasswordIdentity({
        organizationId,
        customerId,
        email: current.email,
        phone: input.phone,
        passwordHash
      });
      return repo.buildCustomerPrincipal(scope);
    });
  }

  async setPassword(input: {
    customer: CustomerPrincipal;
    currentPassword?: string | undefined;
    newPassword: string;
  }): Promise<CustomerPrincipal> {
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const repo = new StorefrontRepository(client);
      await this.lockAuthenticatedCustomer(repo, input.customer);
      const passwordIdentity = await repo.findPasswordIdentity({
        organizationId: input.customer.organizationId,
        customerId: input.customer.customerId
      });

      if (!passwordIdentity) {
        if (
          input.customer.authMethod !== 'email' ||
          !input.customer.emailVerified ||
          input.customer.googleLinked
        ) {
          throw new ValidationFailedError('Potvrdite svoj identitet pre dodavanja lozinke.');
        }
        this.assertPasswordSetupAllowed(input.customer);
        if (
          input.newPassword.length < 8 ||
          !/[A-Z]/.test(input.newPassword) ||
          !/\d/.test(input.newPassword)
        ) {
          throw new ValidationFailedError(
            'Lozinka mora imati najmanje 8 karaktera, veliko slovo i broj.'
          );
        }
      } else if (
        !input.currentPassword ||
        !(await verify(passwordIdentity.passwordHash, input.currentPassword))
      ) {
        throw new InvalidCredentialsError();
      }

      await repo.savePasswordIdentity({
        organizationId: input.customer.organizationId,
        customerId: input.customer.customerId,
        email: input.customer.email,
        phone: input.customer.phone,
        passwordHash: await hash(input.newPassword, { type: argon2id })
      });

      return repo.buildCustomerPrincipal({
        organizationId: input.customer.organizationId,
        customerId: input.customer.customerId,
        sessionFamilyId: input.customer.sessionFamilyId,
        ...(input.customer.sessionId ? { sessionId: input.customer.sessionId } : {})
      });
    });
  }

  startGoogleOAuth(
    organizationId: string,
    browserState: string,
    returnTo?: string,
    webCookieNonce?: string
  ): string {
    this.assertGoogleOAuthConfigured();
    if (!/^[a-f0-9]{64}$/.test(browserState)) throw new InvalidTokenError();
    const state = signJwt(
      {
        typ: 'access',
        sub: 'google-oauth-state',
        org: organizationId,
        jti: randomUUID(),
        provider: 'google',
        browserState,
        webCookieNonce,
        returnTo: this.resolveOAuthReturnUrl(returnTo)
      },
      this.config.JWT_ACCESS_SECRET,
      600
    );
    return this.googleAuthorizationUrl(state);
  }

  startGoogleLinkOAuth(
    customer: CustomerPrincipal,
    browserState: string,
    returnTo?: string,
    webCookieNonce?: string
  ): string {
    this.assertGoogleOAuthConfigured();
    if (!customer.email || !customer.sessionId || !/^[a-f0-9]{64}$/.test(browserState)) {
      throw new InvalidTokenError();
    }
    const state = signJwt(
      {
        typ: 'access',
        sub: 'google-oauth-state',
        org: customer.organizationId,
        jti: randomUUID(),
        provider: 'google',
        purpose: 'link',
        linkCustomerId: customer.customerId,
        linkSessionId: customer.sessionId,
        linkFamilyId: customer.sessionFamilyId,
        webCookieNonce,
        browserState,
        returnTo: this.resolveOAuthReturnUrl(returnTo)
      },
      this.config.JWT_ACCESS_SECRET,
      600
    );
    return this.googleAuthorizationUrl(state);
  }

  /** Reuses the configured Google client and its existing callback URI. */
  googleAuthorizationUrl(state: string): string {
    this.assertGoogleOAuthConfigured();
    const authorizationUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authorizationUrl.search = new URLSearchParams({
      client_id: this.config.GOOGLE_OAUTH_CLIENT_ID,
      redirect_uri: this.googleCallbackUrl(),
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account'
    }).toString();
    return authorizationUrl.toString();
  }

  async loginWithGoogle(input: { organizationId: string; code: string; state: string }) {
    this.assertGoogleOAuthConfigured();
    const state = verifyJwt(input.state, this.config.JWT_ACCESS_SECRET, 'access');
    if (
      state.sub !== 'google-oauth-state' ||
      state.org !== input.organizationId ||
      state.provider !== 'google' ||
      typeof state.browserState !== 'string' ||
      !/^[a-f0-9]{64}$/.test(state.browserState)
    ) {
      throw new InvalidTokenError();
    }

    const identity = await this.verifyGoogleIdentity(input.code);
    const googleSubject = identity.subject;
    const googleEmail = identity.email;

    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const repo = new StorefrontRepository(client);
      if (state.purpose === 'link') {
        if (
          typeof state.linkCustomerId !== 'string' ||
          typeof state.linkSessionId !== 'string' ||
          typeof state.linkFamilyId !== 'string'
        )
          throw new InvalidTokenError();
        const target = await client.query<{ id: string; email: string | null; active: boolean }>(
          `SELECT id, email, active FROM customers
           WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE`,
          [input.organizationId, state.linkCustomerId]
        );
        const customer = target.rows[0];
        if (!customer?.active || customer.email?.trim().toLowerCase() !== googleEmail) {
          throw new InvalidCredentialsError();
        }
        const sourceSession = await client.query(
          `SELECT id FROM customer_sessions
           WHERE organization_id=$1 AND customer_id=$2 AND family_id=$3 AND id=$4
             AND revoked_at IS NULL AND expires_at>now() FOR UPDATE`,
          [input.organizationId, customer.id, state.linkFamilyId, state.linkSessionId]
        );
        if (sourceSession.rowCount !== 1) throw new InvalidTokenError();
        // Check inactive identities too: an upsert must never reactivate a
        // Google subject that is owned by a different customer.
        const existingIdentity = await client.query<{ customer_id: string }>(
          `SELECT customer_id FROM customer_identities
           WHERE organization_id=$1 AND provider='google' AND provider_subject=$2 FOR UPDATE`,
          [input.organizationId, googleSubject]
        );
        if (existingIdentity.rows[0] && existingIdentity.rows[0].customer_id !== customer.id) {
          throw new InvalidCredentialsError();
        }
        // Replace pre-existing credentials even if the email was already
        // verified: that alone does not prove who chose the old password/phone.
        await client.query(
          `UPDATE customer_identities SET active=false, updated_at=now()
           WHERE organization_id=$1 AND customer_id=$2 AND provider='password'`,
          [input.organizationId, customer.id]
        );
        await repo.revokeCustomerSessions(
          input.organizationId,
          customer.id,
          'google_identity_linked'
        );
        await repo.linkOAuthIdentity({
          organizationId: input.organizationId,
          customerId: customer.id,
          provider: 'google',
          providerSubject: googleSubject
        });
        await client.query(
          `UPDATE customers SET email_verified=true, phone=NULL, phone_verified=false,
             updated_at=now(), version=version+1
           WHERE organization_id=$1 AND id=$2`,
          [input.organizationId, customer.id]
        );
        const session = await this.createSession(repo, input.organizationId, customer.id, 'google');
        const principal = await repo.buildCustomerPrincipal({
          organizationId: input.organizationId,
          customerId: customer.id,
          sessionFamilyId: session.familyId,
          sessionId: session.id
        });
        return {
          user: serializeCustomerPrincipal(principal),
          ...this.issueTokenPair(principal, session.refreshToken)
        };
      }
      let customer = await repo.findOAuthCustomer({
        organizationId: input.organizationId,
        provider: 'google',
        providerSubject: googleSubject
      });
      if (!customer) {
        customer = await repo.findCustomerByEmail({
          organizationId: input.organizationId,
          email: googleEmail
        });
        if (customer) {
          // An email match alone cannot authorize linking an existing account:
          // it may have been registered by someone who never owned the address.
          throw new InvalidCredentialsError();
        } else {
          customer = await repo.createGoogleCustomer({
            organizationId: input.organizationId,
            email: googleEmail,
            displayName: identity.displayName,
            photoUrl: identity.photoUrl,
            providerSubject: googleSubject
          });
        }
      }
      const session = await this.createSession(
        repo,
        customer.organizationId,
        customer.id,
        'google'
      );
      const principal = await repo.buildCustomerPrincipal({
        organizationId: customer.organizationId,
        customerId: customer.id,
        sessionFamilyId: session.familyId,
        sessionId: session.id
      });
      return {
        user: serializeCustomerPrincipal(principal),
        ...this.issueTokenPair(principal, session.refreshToken)
      };
    });
  }

  /**
   * Establishes the same verified Google customer identity without exposing a
   * customer token. The desktop flow later exchanges it for a staff session.
   */
  async resolveDesktopGoogleCustomer(input: {
    organizationId: string;
    code: string;
  }): Promise<CustomerPrincipal> {
    const identity = await this.verifyGoogleIdentity(input.code);
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const repo = new StorefrontRepository(client);
      let customer = await repo.findOAuthCustomer({
        organizationId: input.organizationId,
        provider: 'google',
        providerSubject: identity.subject
      });
      if (!customer) {
        customer = await repo.findCustomerByEmail({
          organizationId: input.organizationId,
          email: identity.email
        });
        if (customer) {
          throw new InvalidCredentialsError();
        } else {
          customer = await repo.createGoogleCustomer({
            organizationId: input.organizationId,
            email: identity.email,
            displayName: identity.displayName,
            photoUrl: identity.photoUrl,
            providerSubject: identity.subject
          });
        }
      }
      const principal = await repo.buildCustomerPrincipal({
        organizationId: customer.organizationId,
        customerId: customer.id,
        sessionFamilyId: randomUUID()
      });
      return { ...principal, authMethod: 'google' as const };
    });
  }

  private async verifyGoogleIdentity(
    code: string
  ): Promise<{ subject: string; email: string; displayName: string; photoUrl: string | null }> {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: this.config.GOOGLE_OAUTH_CLIENT_ID,
        client_secret: this.config.GOOGLE_OAUTH_CLIENT_SECRET,
        redirect_uri: this.googleCallbackUrl(),
        grant_type: 'authorization_code'
      })
    });
    const token = (await tokenResponse.json().catch(() => null)) as {
      access_token?: unknown;
    } | null;
    if (!tokenResponse.ok || typeof token?.access_token !== 'string') {
      throw new ValidationFailedError('Google sign-in could not be completed');
    }

    const profileResponse = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { authorization: `Bearer ${token.access_token}` }
    });
    const profile = (await profileResponse.json().catch(() => null)) as GoogleProfile | null;
    if (
      !profileResponse.ok ||
      !profile ||
      typeof profile.sub !== 'string' ||
      typeof profile.email !== 'string' ||
      profile.email_verified !== true
    ) {
      throw new ValidationFailedError('Google account must have a verified email address');
    }
    return {
      subject: profile.sub,
      email: profile.email.trim().toLowerCase(),
      displayName: googleDisplayName(profile),
      photoUrl: typeof profile.picture === 'string' ? profile.picture : null
    };
  }

  oauthSuccessRedirect(tokens: CustomerTokenPair, state?: string, cookieSession = false): string {
    const url = new URL(this.oauthReturnUrlFromState(state));
    const browserState = state
      ? verifyJwt(state, this.config.JWT_ACCESS_SECRET, 'access').browserState
      : undefined;
    if (typeof browserState !== 'string' || !/^[a-f0-9]{64}$/.test(browserState))
      throw new InvalidTokenError();
    url.hash = new URLSearchParams({
      oauth: 'success',
      browserState,
      ...(cookieSession
        ? { session: 'cookie' }
        : { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken })
    }).toString();
    return url.toString();
  }

  oauthErrorRedirect(state?: string): string {
    const url = new URL(this.oauthReturnUrlFromState(state));
    url.searchParams.set('oauth_error', 'google_sign_in_failed');
    return url.toString();
  }

  async refresh(input: { refreshToken: string }) {
    const payload = verifyJwt(input.refreshToken, this.config.JWT_REFRESH_SECRET, 'refresh');
    if (payload.kind !== 'customer' || !payload.fam) {
      throw new InvalidTokenError();
    }
    return new TransactionManager(this.database.pool, this.logger)
      .run(async (client) => {
        const repo = new StorefrontRepository(client);
        await repo.lockCustomerForAuthentication(payload.org, payload.sub);
        const current = await repo.findActiveRefreshSession({
          organizationId: payload.org,
          customerId: payload.sub,
          familyId: String(payload.fam),
          refreshJti: payload.jti,
          refreshTokenHash: sha256Hex(input.refreshToken)
        });
        const replacementJti = randomUUID();
        const refreshToken = signJwt(
          {
            typ: 'refresh',
            sub: payload.sub,
            org: payload.org,
            fam: current.familyId,
            jti: replacementJti,
            kind: 'customer',
            authMethod: payload.authMethod,
            authTime: payload.authTime
          },
          this.config.JWT_REFRESH_SECRET,
          this.config.REFRESH_TOKEN_TTL_SECONDS
        );
        const replacement = await repo.rotateRefreshSession({
          sessionId: current.id,
          replacementRefreshTokenHash: sha256Hex(refreshToken),
          replacementRefreshJti: replacementJti,
          expiresAt: expiresAt(this.config.REFRESH_TOKEN_TTL_SECONDS)
        });
        const principal = await repo.buildCustomerPrincipal({
          organizationId: payload.org,
          customerId: payload.sub,
          sessionFamilyId: current.familyId,
          sessionId: replacement.id
        });
        return {
          user: serializeCustomerPrincipal(principal),
          ...this.issueTokenPair(principal, refreshToken)
        };
      })
      .catch(async (error: unknown) => {
        // The failed refresh transaction rolls back. Persist family revocation
        // separately, otherwise replay detection silently rolls back with it.
        if (error instanceof InvalidTokenError) {
          await new StorefrontRepository(this.database.pool).revokeSessionFamily(
            payload.org,
            payload.sub,
            String(payload.fam),
            'refresh_reuse_detected'
          );
        }
        throw error;
      });
  }

  async authenticateAccessToken(token: string): Promise<CustomerPrincipal> {
    const payload = verifyJwt(token, this.config.JWT_ACCESS_SECRET, 'access');
    if (payload.kind !== 'customer' || !payload.fam || typeof payload.sid !== 'string') {
      throw new InvalidTokenError();
    }
    const repo = new StorefrontRepository(this.database.pool);
    await repo.assertAccessSession({
      organizationId: payload.org,
      customerId: payload.sub,
      familyId: String(payload.fam),
      sessionId: payload.sid
    });
    const principal = await repo.buildCustomerPrincipal({
      organizationId: payload.org,
      customerId: payload.sub,
      sessionFamilyId: String(payload.fam),
      sessionId: payload.sid
    });
    const authMethod = customerAuthMethod(payload.authMethod);
    this.assertSafeLinkedAccount(principal, authMethod);
    return {
      ...principal,
      ...(authMethod ? { authMethod } : {}),
      ...(typeof payload.authTime === 'number' ? { authenticatedAt: payload.authTime } : {})
    };
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token) {
      return;
    }
    const principal = await this.authenticateAccessToken(token);
    if (principal.sessionId) {
      await new TransactionManager(this.database.pool, this.logger).run(async (client) => {
        const repo = new StorefrontRepository(client);
        await repo.lockCustomerForAuthentication(principal.organizationId, principal.customerId);
        await repo.revokeSessionFamily(
          principal.organizationId,
          principal.customerId,
          principal.sessionFamilyId,
          'logout'
        );
      });
    }
  }

  requireCustomer(token: string | undefined): Promise<CustomerPrincipal> {
    if (!token) {
      throw new AuthenticationRequiredError();
    }
    return this.authenticateAccessToken(token);
  }

  async completePasskeyLogin(client: pg.PoolClient, organizationId: string, customerId: string) {
    const repo = new StorefrontRepository(client);
    const session = await this.createSession(repo, organizationId, customerId, 'passkey');
    const principal = await repo.buildCustomerPrincipal({
      organizationId,
      customerId,
      sessionFamilyId: session.familyId,
      sessionId: session.id
    });
    return {
      user: serializeCustomerPrincipal(principal),
      ...this.issueTokenPair(principal, session.refreshToken)
    };
  }

  private async createSession(
    repo: StorefrontRepository,
    organizationId: string,
    customerId: string,
    authMethod: NonNullable<CustomerPrincipal['authMethod']> = 'password'
  ): Promise<{ id: string; familyId: string; refreshToken: string }> {
    const familyId = randomUUID();
    const refreshJti = randomUUID();
    const refreshToken = signJwt(
      {
        typ: 'refresh',
        sub: customerId,
        org: organizationId,
        fam: familyId,
        jti: refreshJti,
        kind: 'customer',
        authMethod,
        authTime: Math.floor(Date.now() / 1000)
      },
      this.config.JWT_REFRESH_SECRET,
      this.config.REFRESH_TOKEN_TTL_SECONDS
    );
    const session = await repo.createSession({
      organizationId,
      customerId,
      familyId,
      refreshTokenHash: sha256Hex(refreshToken),
      refreshJti,
      expiresAt: expiresAt(this.config.REFRESH_TOKEN_TTL_SECONDS)
    });
    return { id: session.id, familyId, refreshToken };
  }

  private issueTokenPair(principal: CustomerPrincipal, refreshToken: string): CustomerTokenPair {
    const refresh = verifyJwt(refreshToken, this.config.JWT_REFRESH_SECRET, 'refresh');
    const authMethod = customerAuthMethod(refresh.authMethod);
    this.assertSafeLinkedAccount(principal, authMethod);
    const accessToken = signJwt(
      {
        typ: 'access',
        sub: principal.customerId,
        org: principal.organizationId,
        fam: principal.sessionFamilyId,
        jti: randomUUID(),
        sid: principal.sessionId,
        kind: 'customer',
        authMethod,
        authTime: refresh.authTime
      },
      this.config.JWT_ACCESS_SECRET,
      Math.min(this.config.ACCESS_TOKEN_TTL_SECONDS, 900)
    );
    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: Math.min(this.config.ACCESS_TOKEN_TTL_SECONDS, 900),
      refreshExpiresIn: this.config.REFRESH_TOKEN_TTL_SECONDS
    };
  }

  private assertSafeLinkedAccount(principal: CustomerPrincipal, authMethod: unknown): void {
    // Historical email-only merges may still have attacker-chosen passwords or
    // phones. Only Google can access them until the email owner resets the password.
    if (principal.googleLinked && !principal.emailVerified && authMethod !== 'google') {
      throw new InvalidTokenError();
    }
  }

  private async lockAuthenticatedCustomer(
    repo: StorefrontRepository,
    principal: CustomerPrincipal
  ): Promise<void> {
    await repo.lockCustomerForAuthentication(principal.organizationId, principal.customerId);
    if (!principal.sessionId) throw new InvalidTokenError();
    await repo.assertAccessSession({
      organizationId: principal.organizationId,
      customerId: principal.customerId,
      familyId: principal.sessionFamilyId,
      sessionId: principal.sessionId
    });
  }

  private assertGoogleOAuthConfigured(): void {
    if (!this.config.GOOGLE_OAUTH_CLIENT_ID || !this.config.GOOGLE_OAUTH_CLIENT_SECRET) {
      throw new ValidationFailedError('Google OAuth is not configured');
    }
  }

  private googleCallbackUrl(): string {
    return new URL(
      '/api/v1/customer-auth/oauth/google/callback',
      this.config.GOOGLE_OAUTH_CALLBACK_BASE_URL || this.config.API_PUBLIC_BASE_URL
    ).toString();
  }

  private oauthFrontendRedirectUrl(): string {
    if (!this.config.OAUTH_FRONTEND_REDIRECT_URL) {
      throw new ValidationFailedError('OAUTH_FRONTEND_REDIRECT_URL is not configured');
    }
    return this.config.OAUTH_FRONTEND_REDIRECT_URL;
  }

  /**
   * Only allow storefront origins configured for CORS. The requested origin
   * comes from the browser, but is signed into state only after this check, so
   * an OAuth callback can never become an open redirect.
   */
  private resolveOAuthReturnUrl(returnTo: unknown): string {
    const fallback = this.oauthFrontendRedirectUrl();
    if (typeof returnTo !== 'string' || !returnTo) return fallback;
    try {
      const candidate = new URL(returnTo);
      const allowedOrigins = new Set(
        [fallback, ...this.config.CORS_ALLOWED_ORIGINS].map((value) => new URL(value).origin)
      );
      return allowedOrigins.has(candidate.origin) ? candidate.toString() : fallback;
    } catch {
      return fallback;
    }
  }

  private oauthReturnUrlFromState(stateToken?: string): string {
    if (!stateToken) return this.oauthFrontendRedirectUrl();
    try {
      const state = verifyJwt(stateToken, this.config.JWT_ACCESS_SECRET, 'access');
      if (state.sub !== 'google-oauth-state' || state.provider !== 'google') {
        return this.oauthFrontendRedirectUrl();
      }
      return this.resolveOAuthReturnUrl(state.returnTo);
    } catch {
      return this.oauthFrontendRedirectUrl();
    }
  }
}

interface GoogleProfile {
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
  given_name?: unknown;
  family_name?: unknown;
  picture?: unknown;
}

function googleDisplayName(profile: GoogleProfile): string {
  if (typeof profile.name === 'string' && profile.name.trim()) {
    return profile.name.trim().slice(0, 240);
  }
  return (String(profile.email).split('@')[0] ?? 'Google user').slice(0, 240);
}

function customerAuthMethod(value: unknown): CustomerPrincipal['authMethod'] {
  return value === 'email' ||
    value === 'google' ||
    value === 'password' ||
    value === 'phone' ||
    value === 'passkey'
    ? value
    : undefined;
}

export function serializeCustomerPrincipal(principal: CustomerPrincipal) {
  return {
    id: principal.customerId,
    uid: principal.customerId,
    email: principal.email,
    emailVerified: principal.emailVerified,
    phoneNumber: principal.phone,
    phoneVerified: principal.phoneVerified,
    displayName: principal.displayName,
    active: principal.active,
    hasPassword: principal.hasPassword,
    emailLogin:
      principal.authMethod === 'email' && principal.emailVerified && !principal.googleLinked,
    googleLinked: principal.googleLinked,
    passkeyCount: principal.passkeyCount ?? 0,
    organizationId: principal.organizationId
  };
}

function expiresAt(ttlSeconds: number): Date {
  return new Date(Date.now() + ttlSeconds * 1000);
}
