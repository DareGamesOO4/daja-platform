import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { argon2id, hash, verify } from './password-work.js';
import type { AppConfig } from '@daja/config';
import {
  AuthRepository,
  TransactionManager,
  type Database,
  type DbClient,
  type StaffPrincipal,
  type CustomerPrincipal
} from '@daja/database';
import type { Logger } from '@daja/observability';
import {
  InvalidCredentialsError,
  InvalidTokenError,
  PermissionDeniedError,
  ResourceConflictError,
  ResourceNotFoundError,
  sha256Hex,
  signJwt,
  verifyJwt
} from '@daja/security';
import type { RequestContext } from '@daja/shared';
import { createRequestId } from '@daja/shared';
import { CONFIG, DATABASE, LOGGER } from './tokens.js';
import { consumeLoginAttempt } from './login-attempts.js';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  refreshExpiresIn: number;
}

export interface AuthenticatedStaff {
  principal: StaffPrincipal;
  tokens: TokenPair;
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger
  ) {}

  async login(input: {
    organizationId?: string | undefined;
    email: string;
    password: string;
    deviceId: string;
    deviceType?: 'rfiddaja_desktop' | 'rfiddaja_mobile' | undefined;
    deviceName?: string | undefined;
    requestId?: string | undefined;
    correlationId?: string | undefined;
  }): Promise<AuthenticatedStaff> {
    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const repo = new AuthRepository(client);
      const user = await repo.findStaffUserForLogin(input);
      if (!user || !user.active) {
        throw new InvalidCredentialsError();
      }
      await consumeLoginAttempt(this.config, `staff:${user.organizationId}:${user.id}`);
      const passwordOk = await verify(user.passwordHash, input.password);
      if (!passwordOk) {
        throw new InvalidCredentialsError();
      }
      const familyId = randomUUID();
      const refreshJti = randomUUID();
      const refreshExpiresAt = expiresAt(this.config.REFRESH_TOKEN_TTL_SECONDS);
      await repo.ensureLoginDevice({
        organizationId: user.organizationId,
        userId: user.id,
        deviceId: input.deviceId,
        deviceType: input.deviceType,
        deviceName: input.deviceName,
        offlineAuthorizationExpiresAt: refreshExpiresAt
      });
      const refreshPayload = {
        typ: 'refresh' as const,
        sub: user.id,
        org: user.organizationId,
        fam: familyId,
        jti: refreshJti,
        dev: input.deviceId
      };
      const refreshToken = signJwt(
        refreshPayload,
        this.config.JWT_REFRESH_SECRET,
        this.config.REFRESH_TOKEN_TTL_SECONDS
      );
      const session = await repo.createSession({
        organizationId: user.organizationId,
        userId: user.id,
        deviceId: input.deviceId,
        familyId,
        refreshJti,
        refreshTokenHash: sha256Hex(refreshToken),
        expiresAt: refreshExpiresAt
      });
      const principal = await repo.buildPrincipal({
        organizationId: user.organizationId,
        userId: user.id,
        deviceId: input.deviceId,
        sessionFamilyId: familyId,
        sessionId: session.id
      });
      await repo.auditAuthEvent({
        organizationId: principal.organizationId,
        userId: principal.userId,
        deviceId: principal.deviceId,
        sessionId: session.id,
        operation: 'auth.login',
        requestId: input.requestId ?? createRequestId(),
        correlationId: input.correlationId ?? input.requestId ?? createRequestId(),
        payload: { familyId }
      });
      return { principal, tokens: this.issueTokenPair(principal, refreshToken) };
    });
  }

  async loginWithNfcCard(input: {
    cardId: string;
    pin: string;
    deviceId: string;
    deviceType?: 'rfiddaja_desktop' | 'rfiddaja_mobile' | undefined;
    deviceName?: string | undefined;
  }): Promise<AuthenticatedStaff> {
    const result = await new TransactionManager(
      this.database.pool,
      this.logger
    ).run<AuthenticatedStaff | null>(async (client) => {
      const cardResult = await client.query<{
        id: string;
        organization_id: string;
        user_id: string;
        pin_hash: string;
        locked_until: Date | null;
        failed_pin_attempts: number;
        active: boolean;
        user_active: boolean;
      }>(
        `SELECT c.id, c.organization_id, c.user_id, c.pin_hash, c.locked_until,
                 c.failed_pin_attempts, c.active, u.active AS user_active
          FROM staff_nfc_cards c JOIN users u ON u.id = c.user_id AND u.organization_id = c.organization_id
          WHERE c.card_id = $1 AND c.active AND c.revoked_at IS NULL FOR UPDATE`,
        [input.cardId]
      );
      const card = cardResult.rows[0];
      if (!card || !card.user_active || (card.locked_until && card.locked_until > new Date())) {
        throw new InvalidCredentialsError();
      }
      if (!(await verify(card.pin_hash, input.pin))) {
        const attempts = card.failed_pin_attempts + 1;
        await client.query(
          `UPDATE staff_nfc_cards SET failed_pin_attempts = $2,
             locked_until = CASE WHEN $2 >= 5 THEN now() + interval '15 minutes' ELSE NULL END,
             updated_at = now() WHERE id = $1`,
          [card.id, attempts]
        );
        // Commit the failed-attempt counter before reporting invalid credentials.
        return null;
      }
      await client.query(
        `UPDATE staff_nfc_cards SET failed_pin_attempts = 0, locked_until = NULL, updated_at = now() WHERE id = $1`,
        [card.id]
      );
      const repo = new AuthRepository(client);
      const familyId = randomUUID();
      const refreshJti = randomUUID();
      const refreshExpiresAt = expiresAt(this.config.REFRESH_TOKEN_TTL_SECONDS);
      await repo.ensureLoginDevice({
        organizationId: card.organization_id,
        userId: card.user_id,
        deviceId: input.deviceId,
        deviceType: input.deviceType,
        deviceName: input.deviceName,
        offlineAuthorizationExpiresAt: refreshExpiresAt
      });
      const refreshToken = signJwt(
        {
          typ: 'refresh' as const,
          sub: card.user_id,
          org: card.organization_id,
          fam: familyId,
          jti: refreshJti,
          dev: input.deviceId
        },
        this.config.JWT_REFRESH_SECRET,
        this.config.REFRESH_TOKEN_TTL_SECONDS
      );
      const session = await repo.createSession({
        organizationId: card.organization_id,
        userId: card.user_id,
        deviceId: input.deviceId,
        familyId,
        refreshJti,
        refreshTokenHash: sha256Hex(refreshToken),
        expiresAt: refreshExpiresAt
      });
      const principal = await repo.buildPrincipal({
        organizationId: card.organization_id,
        userId: card.user_id,
        deviceId: input.deviceId,
        sessionFamilyId: familyId,
        sessionId: session.id
      });
      await repo.auditAuthEvent({
        organizationId: card.organization_id,
        userId: card.user_id,
        deviceId: input.deviceId,
        sessionId: session.id,
        operation: 'auth.nfc_card_login',
        requestId: createRequestId(),
        correlationId: createRequestId(),
        payload: { cardId: input.cardId }
      });
      return { principal, tokens: this.issueTokenPair(principal, refreshToken) };
    });
    if (!result) throw new InvalidCredentialsError();
    return result;
  }

  async identifyNfcCard(input: {
    cardId: string;
  }): Promise<{ recognized: boolean; displayName?: string }> {
    const result = await this.database.pool.query<{ display_name: string }>(
      `SELECT u.display_name FROM staff_nfc_cards c JOIN users u ON u.id = c.user_id
       WHERE c.card_id = $1 AND c.active AND c.revoked_at IS NULL AND u.active LIMIT 1`,
      [input.cardId]
    );
    const user = result.rows[0];
    return user ? { recognized: true, displayName: user.display_name } : { recognized: false };
  }

  async bindNfcCard(input: {
    organizationId: string;
    actorUserId?: string | undefined;
    deviceId?: string | undefined;
    userEmail: string;
    cardId: string;
    pin: string;
  }): Promise<void> {
    const pinHash = await hash(input.pin, { type: argon2id });
    await new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      const user = await client.query<{ id: string }>(
        `SELECT id FROM users WHERE lower(email) = lower($1) AND organization_id = $2 AND active FOR UPDATE`,
        [input.userEmail, input.organizationId]
      );
      if (user.rowCount !== 1) throw new ResourceNotFoundError('aktivan korisnik sa tom e-adresom');
      const userId = user.rows[0]!.id;
      const occupied = await client.query<{ id: string; user_id: string }>(
        `SELECT id, user_id FROM staff_nfc_cards WHERE card_id = $1 FOR UPDATE`,
        [input.cardId]
      );
      if (occupied.rowCount && occupied.rows[0]?.user_id !== userId) {
        throw new ResourceConflictError('Kartica je već povezana sa drugim korisnikom.');
      }
      if (occupied.rowCount) {
        await client.query(
          `UPDATE staff_nfc_cards
           SET active = true, revoked_at = NULL, pin_hash = $2, failed_pin_attempts = 0,
               locked_until = NULL, updated_at = now()
           WHERE id = $1`,
          [occupied.rows[0]!.id, pinHash]
        );
        return;
      }
      await client.query(
        `UPDATE staff_nfc_cards SET active = false, revoked_at = now(), updated_at = now() WHERE organization_id = $1 AND user_id = $2 AND active AND revoked_at IS NULL`,
        [input.organizationId, userId]
      );
      await client.query(
        `INSERT INTO staff_nfc_cards (organization_id, user_id, card_id, pin_hash) VALUES ($1, $2, $3, $4)`,
        [input.organizationId, userId, input.cardId, pinHash]
      );
    });
  }

  /**
   * Exchanges an already authenticated storefront customer for a staff session.
   * The email is checked against a server-side allowlist before a staff user is
   * provisioned, so a frontend build variable can never grant API permissions.
   */
  async canCreateStorefrontStaffSession(customer: CustomerPrincipal): Promise<boolean> {
    const email = customer.email?.trim().toLowerCase();
    if (
      !email ||
      customer.authMethod !== 'google' ||
      !(await this.hasStorefrontGoogleIdentity(this.database.pool, customer))
    )
      return false;
    return (
      this.storefrontAdminEmails().includes(email) ||
      Boolean(await this.storefrontContributor(this.database.pool, customer.organizationId, email))
    );
  }

  private async hasStorefrontGoogleIdentity(
    client: Pick<DbClient, 'query'>,
    customer: CustomerPrincipal
  ): Promise<boolean> {
    const { rowCount } = await client.query(
      `SELECT 1 FROM customer_identities
       WHERE organization_id = $1 AND customer_id = $2 AND provider = 'google' AND active
       LIMIT 1`,
      [customer.organizationId, customer.customerId]
    );
    return rowCount === 1;
  }

  private async storefrontContributor(
    client: Pick<DbClient, 'query'>,
    organizationId: string,
    email: string
  ) {
    const { rows } = await client.query<{ id: string; organizationId: string }>(
      `SELECT u.id, u.organization_id AS "organizationId"
       FROM users u
       JOIN user_role_assignments ura ON ura.user_id = u.id AND ura.organization_id = u.organization_id AND ura.deleted_at IS NULL
       JOIN roles r ON r.id = ura.role_id AND r.organization_id = u.organization_id AND r.code = 'catalog_contributor' AND r.deleted_at IS NULL
       WHERE u.organization_id = $1 AND u.normalized_email = lower($2) AND u.active
       LIMIT 1`,
      [organizationId, email]
    );
    return rows[0];
  }

  async loginConfiguredStorefrontAdmin(input: {
    customer: CustomerPrincipal;
    deviceId: string;
    requestId?: string | undefined;
    correlationId?: string | undefined;
  }): Promise<AuthenticatedStaff> {
    const email = input.customer.email?.trim().toLowerCase();
    if (!email) throw new PermissionDeniedError('admin.access');
    if (input.customer.authMethod !== 'google') {
      throw new PermissionDeniedError('admin.google_session');
    }

    return new TransactionManager(this.database.pool, this.logger).run(async (client) => {
      if (!(await this.hasStorefrontGoogleIdentity(client, input.customer))) {
        throw new PermissionDeniedError('admin.google_identity');
      }
      const user = this.storefrontAdminEmails().includes(email)
        ? await this.provisionStorefrontAdmin(client, {
            organizationId: input.customer.organizationId,
            email,
            displayName: input.customer.displayName
          })
        : await this.storefrontContributor(client, input.customer.organizationId, email);
      if (!user) throw new PermissionDeniedError('admin.access');
      const repo = new AuthRepository(client);
      const familyId = randomUUID();
      const refreshJti = randomUUID();
      // Browser staff access is bound to the parent session and short-lived.
      // Native Google grants create a standalone, device-bound refresh session.
      const refreshExpiresAt = expiresAt(
        input.customer.sessionId
          ? Math.min(this.config.ACCESS_TOKEN_TTL_SECONDS, 900)
          : this.config.REFRESH_TOKEN_TTL_SECONDS
      );
      await repo.ensureLoginDevice({
        organizationId: user.organizationId,
        userId: user.id,
        deviceId: input.deviceId,
        offlineAuthorizationExpiresAt: refreshExpiresAt
      });
      const refreshToken = signJwt(
        {
          typ: 'refresh' as const,
          sub: user.id,
          org: user.organizationId,
          fam: familyId,
          jti: refreshJti,
          dev: input.deviceId
        },
        this.config.JWT_REFRESH_SECRET,
        this.config.REFRESH_TOKEN_TTL_SECONDS
      );
      const session = await repo.createSession({
        organizationId: user.organizationId,
        userId: user.id,
        deviceId: input.deviceId,
        familyId,
        refreshJti,
        refreshTokenHash: sha256Hex(refreshToken),
        expiresAt: refreshExpiresAt
      });
      const principal = await repo.buildPrincipal({
        organizationId: user.organizationId,
        userId: user.id,
        deviceId: input.deviceId,
        sessionFamilyId: familyId,
        sessionId: session.id
      });
      await repo.auditAuthEvent({
        organizationId: principal.organizationId,
        userId: principal.userId,
        deviceId: principal.deviceId,
        sessionId: session.id,
        operation: 'auth.storefront_admin_login',
        requestId: input.requestId ?? createRequestId(),
        correlationId: input.correlationId ?? input.requestId ?? createRequestId(),
        payload: { customerId: input.customer.customerId }
      });
      // Desktop grants have no storefront session. Web sessions remain bound to
      // their actual customer family, including after customer token rotation.
      return {
        principal,
        tokens: this.issueTokenPair(
          principal,
          refreshToken,
          input.customer.sessionId ? input.customer : undefined
        )
      };
    });
  }

  async refresh(input: { refreshToken: string }): Promise<AuthenticatedStaff> {
    const payload = verifyJwt(input.refreshToken, this.config.JWT_REFRESH_SECRET, 'refresh');
    const familyId = payload.fam;
    const deviceId = payload.dev;
    if (!familyId || !deviceId) {
      throw new InvalidTokenError();
    }
    return new TransactionManager(this.database.pool, this.logger)
      .run(async (client) => {
        const repo = new AuthRepository(client);
        const current = await repo.findActiveRefreshSession({
          organizationId: payload.org,
          userId: payload.sub,
          deviceId,
          familyId,
          refreshJti: payload.jti,
          refreshTokenHash: sha256Hex(input.refreshToken)
        });
        const replacementJti = randomUUID();
        const refreshToken = signJwt(
          {
            typ: 'refresh',
            sub: payload.sub,
            org: payload.org,
            fam: familyId,
            jti: replacementJti,
            dev: deviceId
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
        const principal = await repo.buildPrincipal({
          organizationId: payload.org,
          userId: payload.sub,
          deviceId,
          sessionFamilyId: familyId,
          sessionId: replacement.id
        });
        return { principal, tokens: this.issueTokenPair(principal, refreshToken) };
      })
      .catch(async (error: unknown) => {
        // The failed refresh transaction rolls back. Persist family revocation
        // separately, otherwise replay detection silently rolls back with it.
        if (error instanceof InvalidTokenError) {
          await new AuthRepository(this.database.pool).revokeSessionFamily(
            payload.org,
            familyId,
            'refresh_reuse_detected'
          );
        }
        throw error;
      });
  }

  async logout(ctx: RequestContext): Promise<void> {
    if (!('sessionId' in ctx) || typeof ctx.sessionId !== 'string') {
      return;
    }
    await new AuthRepository(this.database.pool).revokeSession(ctx.sessionId, 'logout');
  }

  async authenticateAccessToken(
    token: string,
    input: { deviceId?: string | undefined; locationId?: string | undefined } = {}
  ): Promise<RequestContext & { sessionId?: string }> {
    const payload = verifyJwt(token, this.config.JWT_ACCESS_SECRET, 'access');
    if (!payload.dev || !payload.fam || typeof payload.sid !== 'string') {
      throw new InvalidTokenError();
    }
    if (input.deviceId && input.deviceId !== payload.dev) {
      throw new PermissionDeniedError('device.match');
    }
    if (payload.parentCustomerId !== undefined || payload.parentCustomerFamilyId !== undefined) {
      if (
        typeof payload.parentCustomerId !== 'string' ||
        typeof payload.parentCustomerFamilyId !== 'string'
      )
        throw new InvalidTokenError();
      // Reject previously issued admin tokens that did not bind Google session provenance.
      if (payload.parentCustomerAuthMethod !== 'google') throw new InvalidTokenError();
      const parent = await this.database.pool.query(
        `SELECT 1 FROM customer_sessions
        WHERE organization_id=$1 AND customer_id=$2 AND family_id=$3 AND revoked_at IS NULL AND expires_at>now() LIMIT 1`,
        [payload.org, payload.parentCustomerId, payload.parentCustomerFamilyId]
      );
      if (!parent.rowCount)
        throw new InvalidTokenError('Parent customer session is no longer active');
    }
    const repo = new AuthRepository(this.database.pool);
    if (typeof payload.sid === 'string') {
      await repo.assertAccessSession({
        organizationId: payload.org,
        userId: payload.sub,
        deviceId: payload.dev,
        familyId: payload.fam,
        sessionId: payload.sid
      });
    }
    const principalInput = {
      organizationId: payload.org,
      userId: payload.sub,
      deviceId: payload.dev,
      sessionFamilyId: payload.fam,
      ...(typeof payload.sid === 'string' ? { sessionId: payload.sid } : {})
    };
    const principal = await repo.buildPrincipal(principalInput);
    if (input.locationId) {
      await repo.assertLocationAccess({
        organizationId: principal.organizationId,
        userId: principal.userId,
        locationId: input.locationId
      });
    }
    return {
      requestId: createRequestId(),
      correlationId: createRequestId(),
      organizationId: principal.organizationId,
      userId: principal.userId,
      deviceId: principal.deviceId,
      ...(input.locationId ? { locationId: input.locationId } : {}),
      roles: principal.roles,
      permissions: principal.permissions,
      scopedGrants: principal.scopedGrants,
      policyVersion: principal.policyVersion,
      isOwner: principal.isOwner,
      ...(principal.sessionId ? { sessionId: principal.sessionId } : {})
    };
  }

  async hashPassword(password: string): Promise<string> {
    return hash(password, { type: argon2id });
  }

  private issueTokenPair(
    principal: StaffPrincipal,
    refreshToken: string,
    parent?: CustomerPrincipal
  ): TokenPair {
    const accessToken = signJwt(
      {
        typ: 'access',
        sub: principal.userId,
        org: principal.organizationId,
        fam: principal.sessionFamilyId,
        jti: randomUUID(),
        dev: principal.deviceId,
        sid: principal.sessionId,
        ...(parent
          ? {
              parentCustomerId: parent.customerId,
              parentCustomerFamilyId: parent.sessionFamilyId,
              parentCustomerAuthMethod: parent.authMethod
            }
          : {})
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

  private storefrontAdminEmails(): string[] {
    return this.config.STOREFRONT_ADMIN_EMAILS.split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean);
  }

  private async provisionStorefrontAdmin(
    client: Pick<Database['pool'], 'query'>,
    input: { organizationId: string; email: string; displayName: string }
  ): Promise<{ id: string; organizationId: string }> {
    const existingUser = await client.query<{ id: string; organization_id: string }>(
      `SELECT id, organization_id FROM users
       WHERE organization_id = $1 AND normalized_email = lower($2)
       FOR UPDATE`,
      [input.organizationId, input.email]
    );
    let user = existingUser.rows[0];
    if (!user) {
      const created = await client.query<{ id: string; organization_id: string }>(
        `INSERT INTO users (organization_id, email, display_name, active)
         VALUES ($1, $2, $3, true)
         RETURNING id, organization_id`,
        [input.organizationId, input.email, input.displayName || input.email]
      );
      user = created.rows[0];
    } else {
      await client.query(
        `UPDATE users SET active = true, display_name = $3, updated_at = now()
         WHERE id = $1 AND organization_id = $2`,
        [user.id, input.organizationId, input.displayName || input.email]
      );
    }

    const existingRole = await client.query<{ id: string }>(
      `SELECT id FROM roles WHERE organization_id = $1 AND lower(name) = 'storefront_admin' FOR UPDATE`,
      [input.organizationId]
    );
    let roleId = existingRole.rows[0]?.id;
    if (!roleId) {
      const created = await client.query<{ id: string }>(
        `INSERT INTO roles (organization_id, name, description, system_role)
         VALUES ($1, 'storefront_admin', 'Full administrator provisioned from the storefront allowlist', true)
         RETURNING id`,
        [input.organizationId]
      );
      roleId = created.rows[0]?.id;
    }
    if (!user || !roleId) {
      throw new InvalidCredentialsError();
    }
    await client.query(
      `INSERT INTO role_permissions (role_id, permission_id)
       SELECT $1, id FROM permissions
       ON CONFLICT DO NOTHING`,
      [roleId]
    );
    await client.query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [user.id, roleId]
    );
    return { id: user.id, organizationId: user.organization_id };
  }
}

function expiresAt(ttlSeconds: number): Date {
  return new Date(Date.now() + ttlSeconds * 1000);
}
