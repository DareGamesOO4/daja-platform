import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Database } from '@daja/database';
import { RfidRepository } from '@daja/database';
import type { RequestContext } from '@daja/shared';
import { ResourceConflictError, ValidationFailedError } from '@daja/security';
import { DATABASE } from './tokens.js';
import { RealtimeGateway } from './realtime.gateway.js';

export type ScanStatus =
  'awaiting_epc' | 'awaiting_barcode' | 'completed' | 'cancelled' | 'expired';
const SESSION_SECONDS = 300;
const EXTENSION_GRACE_SECONDS = 30;
const LEASE_SECONDS = SESSION_SECONDS + EXTENSION_GRACE_SECONDS;
const newSessionDuration = {
  expiresInSeconds: SESSION_SECONDS,
  extensionGraceSeconds: EXTENSION_GRACE_SECONDS
};

interface SessionRow {
  id: string;
  station_id: string;
  requester_user_id: string;
  requester_client_id: string;
  status: ScanStatus;
  epc: string | null;
  barcode: string | null;
  product: Record<string, unknown> | null;
  expires_at: string;
}
interface FindSessionRow {
  id: string;
  station_id: string;
  requester_user_id: string;
  status: 'active' | 'completed' | 'cancelled' | 'expired';
  epc: string;
  product: Record<string, unknown> | null;
  last_proximity: Record<string, unknown> | null;
  expires_at: string;
}

@Injectable()
export class ReaderStationService {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    private readonly realtime: RealtimeGateway
  ) {}

  async register(
    ctx: RequestContext,
    input: {
      name: string;
      locationId?: string | undefined;
      hardwareKey?: string | undefined;
      resetActive?: true | undefined;
    }
  ): Promise<Record<string, unknown>> {
    if (!ctx.deviceId) throw new ValidationFailedError('Reader Station zahteva identitet uređaja.');
    const registrationStartedAt = new Date();
    const hardwareKey = input.hardwareKey ?? ctx.deviceId;
    const existing = await this.database.query<{ id: string; device_id: string }>(
      `SELECT id,device_id FROM rfid_reader_stations WHERE organization_id=$1 AND (hardware_key=$2 OR (hardware_key IS NULL AND device_id=$3)) ORDER BY last_seen_at DESC LIMIT 1`,
      [ctx.organizationId, hardwareKey, ctx.deviceId]
    );
    const id = existing.rows[0]?.id ?? randomUUID();
    const result = await this.database.query<{
      id: string;
      name: string;
      location_id: string | null;
    }>(
      `INSERT INTO rfid_reader_stations (id, organization_id, device_id, hardware_key, name, location_id, registered_by, last_seen_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,now())
       ON CONFLICT (id) DO UPDATE SET device_id=EXCLUDED.device_id, hardware_key=EXCLUDED.hardware_key, name=EXCLUDED.name, location_id=EXCLUDED.location_id, registered_by=EXCLUDED.registered_by, last_seen_at=now(), updated_at=now()
       RETURNING id,name,location_id`,
      [
        id,
        ctx.organizationId,
        ctx.deviceId,
        hardwareKey,
        input.name,
        input.locationId ?? null,
        ctx.userId
      ]
    );
    await this.database.query(
      `UPDATE rfid_reader_stations SET last_seen_at=now()-interval '1 day', updated_at=now()
       WHERE organization_id=$1 AND id<>$2 AND hardware_key IS NULL AND name=$3`,
      [ctx.organizationId, id, input.name]
    );
    const row = result.rows[0]!;
    if (input.resetActive && existing.rows[0]?.device_id === ctx.deviceId) {
      await this.closeInactiveSessions(ctx.organizationId, {
        stationId: id,
        startedBefore: registrationStartedAt
      });
    }
    return { id: row.id, name: row.name, locationId: row.location_id, online: true };
  }

  async heartbeat(ctx: RequestContext, stationId: string, expireSessions = false): Promise<void> {
    if (!ctx.deviceId) throw new ValidationFailedError('Reader Station zahteva identitet uređaja.');
    const result = await this.database.query(
      `UPDATE rfid_reader_stations SET last_seen_at=now(), updated_at=now() WHERE id=$1 AND organization_id=$2 AND device_id=$3`,
      [stationId, ctx.organizationId, ctx.deviceId]
    );
    if (!result.rowCount)
      throw new ValidationFailedError('Reader station does not belong to this device.');
    if (expireSessions) await this.closeInactiveSessions(ctx.organizationId);
  }

  async list(ctx: RequestContext): Promise<readonly Record<string, unknown>[]> {
    await this.closeInactiveSessions(ctx.organizationId);
    const result = await this.database.query<{
      id: string;
      name: string;
      location_id: string | null;
      last_seen_at: string;
      busy: boolean;
    }>(
      `SELECT station.id,station.name,station.location_id,station.last_seen_at,
              (EXISTS(SELECT 1 FROM rfid_reader_scan_sessions session WHERE session.station_id=station.id AND session.status IN ('awaiting_epc','awaiting_barcode') AND session.expires_at>now()) OR EXISTS(SELECT 1 FROM rfid_reader_find_sessions find_session WHERE find_session.station_id=station.id AND find_session.status='active' AND find_session.expires_at>now())) AS busy
       FROM rfid_reader_stations station WHERE station.organization_id=$1 AND station.last_seen_at > now() - interval '45 seconds' ORDER BY station.last_seen_at DESC`,
      [ctx.organizationId]
    );
    return result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      locationId: row.location_id,
      online: true,
      busy: row.busy,
      lastSeenAt: row.last_seen_at
    }));
  }

  async start(
    ctx: RequestContext,
    input: { stationId: string; clientId: string; preview?: Record<string, unknown> | undefined }
  ): Promise<Record<string, unknown>> {
    await this.closeInactiveSessions(ctx.organizationId);
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.stationId]);
      const station = await client.query<{ id: string }>(
        `SELECT id FROM rfid_reader_stations WHERE id=$1 AND organization_id=$2 AND last_seen_at > now() - interval '45 seconds'`,
        [input.stationId, ctx.organizationId]
      );
      if (!station.rows[0]) throw new ValidationFailedError('Izabrani G2 čitač nije online.');
      const active = await client.query(
        `SELECT 1 WHERE EXISTS(SELECT 1 FROM rfid_reader_scan_sessions WHERE station_id=$1 AND status IN ('awaiting_epc','awaiting_barcode') AND expires_at > now()) OR EXISTS(SELECT 1 FROM rfid_reader_find_sessions WHERE station_id=$1 AND status='active' AND expires_at > now())`,
        [input.stationId]
      );
      if (active.rows[0])
        throw new ResourceConflictError('Čitač je zauzet. Sačekajte da se trenutna sesija završi.');
      const id = randomUUID();
      const preview = input.preview ? { found: true, ...input.preview } : null;
      await client.query(
        `INSERT INTO rfid_reader_scan_sessions (id,organization_id,station_id,requester_user_id,requester_client_id,status,product,expires_at) VALUES ($1,$2,$3,$4,$5,'awaiting_epc',$6::jsonb,now()+$7::int*interval '1 second')`,
        [
          id,
          ctx.organizationId,
          input.stationId,
          ctx.userId,
          input.clientId,
          JSON.stringify(preview),
          LEASE_SECONDS
        ]
      );
      await client.query('COMMIT');
      this.realtime.publishToStation(ctx.organizationId, input.stationId, 'reader.scan.start', {
        sessionId: id,
        phase: 'epc',
        product: preview,
        ...newSessionDuration
      });
      return { id, stationId: input.stationId, status: 'awaiting_epc', ...newSessionDuration };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async startFind(
    ctx: RequestContext,
    input: {
      stationId: string;
      clientId: string;
      epc: string;
      preview?: Record<string, unknown> | undefined;
    }
  ): Promise<Record<string, unknown>> {
    await this.closeInactiveSessions(ctx.organizationId);
    const client = await this.database.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.stationId]);
      const station = await client.query<{ id: string }>(
        `SELECT id FROM rfid_reader_stations WHERE id=$1 AND organization_id=$2 AND last_seen_at>now()-interval '45 seconds'`,
        [input.stationId, ctx.organizationId]
      );
      if (!station.rows[0]) throw new ValidationFailedError('Izabrani G2 čitač nije online.');
      const active = await client.query(
        `SELECT 1 WHERE EXISTS(SELECT 1 FROM rfid_reader_scan_sessions WHERE station_id=$1 AND status IN ('awaiting_epc','awaiting_barcode') AND expires_at>now()) OR EXISTS(SELECT 1 FROM rfid_reader_find_sessions WHERE station_id=$1 AND status='active' AND expires_at>now())`,
        [input.stationId]
      );
      if (active.rows[0])
        throw new ResourceConflictError('Čitač je zauzet. Sačekajte da se trenutna sesija završi.');
      const id = randomUUID(),
        epc = input.epc.replace(/[\s:._-]/g, '').toUpperCase(),
        product = input.preview ? { found: true, ...input.preview } : null;
      await client.query(
        `INSERT INTO rfid_reader_find_sessions (id,organization_id,station_id,requester_user_id,requester_client_id,epc,product,status,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'active',now()+$8::int*interval '1 second')`,
        [
          id,
          ctx.organizationId,
          input.stationId,
          ctx.userId,
          input.clientId,
          epc,
          JSON.stringify(product),
          LEASE_SECONDS
        ]
      );
      await client.query('COMMIT');
      const payload = { sessionId: id, epc, product, ...newSessionDuration };
      this.realtime.publishToStation(
        ctx.organizationId,
        input.stationId,
        'reader.find.start',
        payload
      );
      return { ...payload, id, status: 'active' };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async findProximity(
    ctx: RequestContext,
    stationId: string,
    input: { sessionId: string; epc: string; rssi: number; proximity: number }
  ): Promise<Record<string, unknown>> {
    if (!ctx.deviceId) throw new ValidationFailedError('Reader Station zahteva identitet uređaja.');
    const sample = {
      epc: input.epc,
      rssi: input.rssi,
      proximity: input.proximity,
      seenAt: new Date().toISOString()
    };
    const result = await this.database.query(
      `UPDATE rfid_reader_find_sessions AS session SET last_proximity=$4::jsonb
       FROM rfid_reader_stations AS station
       WHERE session.id=$1 AND session.station_id=$2 AND session.organization_id=$3
         AND session.status='active' AND session.expires_at>now()
         AND station.id=session.station_id AND station.organization_id=session.organization_id AND station.device_id=$5`,
      [input.sessionId, stationId, ctx.organizationId, JSON.stringify(sample), ctx.deviceId]
    );
    if (!result.rowCount) throw new ValidationFailedError('Sesija pronalaženja nije aktivna.');
    const payload = { sessionId: input.sessionId, ...sample };
    this.realtime.publishToSession(
      ctx.organizationId,
      input.sessionId,
      'reader.find.proximity',
      payload
    );
    return payload;
  }
  async completeFind(ctx: RequestContext, stationId: string, sessionId: string): Promise<void> {
    await this.closeInactiveSessions(ctx.organizationId);
    await this.heartbeat(ctx, stationId);
    const result = await this.database.query<{ label_edits: unknown }>(
      `UPDATE rfid_reader_find_sessions SET status='completed',completed_at=now()
       WHERE id=$1 AND station_id=$2 AND organization_id=$3 AND status='active' AND expires_at>now()
       RETURNING product->'labelEdits' AS label_edits`,
      [sessionId, stationId, ctx.organizationId]
    );
    if (result.rows[0])
      this.publishSessionClosed(
        ctx.organizationId,
        stationId,
        sessionId,
        'find',
        'completed',
        result.rows[0].label_edits
      );
  }

  async cancelFind(ctx: RequestContext, sessionId: string): Promise<void> {
    const result = await this.database.query<FindSessionRow>(
      `UPDATE rfid_reader_find_sessions SET status='cancelled',completed_at=now()
       WHERE id=$1 AND organization_id=$2 AND requester_user_id=$3 AND status='active' RETURNING *`,
      [sessionId, ctx.organizationId, ctx.userId]
    );
    const row = result.rows[0];
    if (row)
      this.publishSessionClosed(
        ctx.organizationId,
        row.station_id,
        sessionId,
        'find',
        'cancelled',
        row.product?.labelEdits
      );
  }
  async findSession(ctx: RequestContext, sessionId: string): Promise<Record<string, unknown>> {
    await this.closeInactiveSessions(ctx.organizationId);
    const result = await this.database.query<FindSessionRow>(
      `SELECT id,station_id,requester_user_id,status,epc,product,last_proximity,expires_at FROM rfid_reader_find_sessions WHERE id=$1 AND organization_id=$2 AND requester_user_id=$3`,
      [sessionId, ctx.organizationId, ctx.userId]
    );
    const row = result.rows[0];
    if (!row) throw new ValidationFailedError('Sesija pronalaženja nije pronađena.');
    return {
      id: row.id,
      stationId: row.station_id,
      status: row.status,
      epc: row.epc,
      product: row.product,
      lastProximity: row.last_proximity,
      expiresAt: row.expires_at
    };
  }

  async abortFind(ctx: RequestContext, stationId: string, sessionId: string): Promise<void> {
    await this.heartbeat(ctx, stationId);
    const result = await this.database.query<{
      status: 'cancelled' | 'expired';
      label_edits: unknown;
    }>(
      `UPDATE rfid_reader_find_sessions SET status=CASE WHEN expires_at<=now() THEN 'expired' ELSE 'cancelled' END, completed_at=now()
       WHERE id=$1 AND station_id=$2 AND organization_id=$3 AND status='active' RETURNING status,product->'labelEdits' AS label_edits`,
      [sessionId, stationId, ctx.organizationId]
    );
    const row = result.rows[0];
    if (row)
      this.publishSessionClosed(
        ctx.organizationId,
        stationId,
        sessionId,
        'find',
        row.status,
        row.label_edits
      );
  }

  async updateLabel(
    ctx: RequestContext,
    stationId: string,
    kind: 'sessions' | 'find-sessions',
    sessionId: string,
    {
      visualSpecs = {},
      ...label
    }: {
      sku?: string | undefined;
      variantName?: string | undefined;
      visualSpecs?: Record<string, string> | undefined;
    }
  ): Promise<Record<string, unknown>> {
    await this.closeInactiveSessions(ctx.organizationId);
    await this.heartbeat(ctx, stationId);
    const finding = kind === 'find-sessions';
    const table = finding ? 'rfid_reader_find_sessions' : 'rfid_reader_scan_sessions';
    const status = finding ? "status='active'" : "status IN ('awaiting_epc','awaiting_barcode')";
    const result = await this.database.query<{ product: Record<string, unknown> }>(
      `UPDATE ${table} SET product=product || $4::jsonb || jsonb_build_object(
         'visualSpecs', coalesce(product->'visualSpecs', '{}'::jsonb) || $5::jsonb,
         'labelEdits', coalesce(product->'labelEdits', '{}'::jsonb) || $4::jsonb ||
           jsonb_build_object('visualSpecs', coalesce(product->'labelEdits'->'visualSpecs', '{}'::jsonb) || $5::jsonb))
       WHERE organization_id=$1 AND station_id=$2 AND id=$3 AND ${status}
         AND expires_at>now() AND product IS NOT NULL RETURNING product`,
      [ctx.organizationId, stationId, sessionId, JSON.stringify(label), JSON.stringify(visualSpecs)]
    );
    const row = result.rows[0];
    if (!row)
      throw new ValidationFailedError('Sesija za unos podataka sa nalepnice više nije aktivna.');
    const payload = { sessionId, product: { labelEdits: row.product.labelEdits } };
    this.realtime.publishToSession(ctx.organizationId, sessionId, 'reader.label.updated', payload);
    return payload;
  }

  async extend(
    ctx: RequestContext,
    stationId: string,
    kind: 'sessions' | 'find-sessions',
    sessionId: string
  ): Promise<Record<string, unknown>> {
    await this.heartbeat(ctx, stationId);
    const table =
      kind === 'find-sessions' ? 'rfid_reader_find_sessions' : 'rfid_reader_scan_sessions';
    const active =
      kind === 'find-sessions'
        ? "status='active'"
        : "status IN ('awaiting_epc','awaiting_barcode')";
    const result = await this.database.query<{
      expiresAt: Date;
      secondsLeft: number;
      status: string;
      product: Record<string, unknown> | null;
    }>(
      `UPDATE ${table} SET expires_at=CASE WHEN expires_at<=now()+($4::int+2)*interval '1 second'
         THEN now()+$5::int*interval '1 second' ELSE expires_at END
       WHERE organization_id=$1 AND station_id=$2 AND id=$3 AND ${active} AND expires_at>now()
       RETURNING expires_at AS "expiresAt", ceil(extract(epoch FROM expires_at-now()))::int AS "secondsLeft", status, product`,
      [ctx.organizationId, stationId, sessionId, EXTENSION_GRACE_SECONDS, LEASE_SECONDS]
    );
    const lease = result.rows[0];
    if (!lease)
      throw new ValidationFailedError('Sesija je istekla. Pokrenite novi zahtev sa sajta.');
    const payload = {
      sessionId,
      expiresAt: lease.expiresAt,
      expiresInSeconds: lease.secondsLeft - EXTENSION_GRACE_SECONDS,
      extensionGraceSeconds: EXTENSION_GRACE_SECONDS
    };
    this.realtime.publishToSession(
      ctx.organizationId,
      sessionId,
      'reader.session.extended',
      payload
    );
    return { ...payload, status: lease.status, product: lease.product };
  }

  async epc(
    ctx: RequestContext,
    stationId: string,
    sessionId: string,
    rawEpc: string
  ): Promise<Record<string, unknown>> {
    const session = await this.stationSession(ctx, stationId, sessionId, 'awaiting_epc');
    const epc = rawEpc.replace(/[\s:._-]/g, '').toUpperCase();
    if (!epc) throw new ValidationFailedError('EPC nije validan.');
    const resolved = (await new RfidRepository(this.database.pool).resolvePublic(
      ctx,
      epc
    )) as Record<string, unknown>;
    const fallback = session.product ?? (await this.stationProduct(ctx.organizationId, resolved));
    const result = await this.database.query<{
      product: Record<string, unknown>;
      expires_at: Date;
    }>(
      `UPDATE rfid_reader_scan_sessions SET status='awaiting_barcode',epc=$2,product=coalesce(product,$3::jsonb)
       WHERE id=$1 AND status='awaiting_epc' AND expires_at>now() RETURNING product,expires_at`,
      [session.id, epc, JSON.stringify(fallback)]
    );
    const row = result.rows[0];
    if (!row?.product) throw new ValidationFailedError('Sesija više nije aktivna.');
    const payload = {
      sessionId,
      phase: 'barcode',
      epc,
      product: row.product,
      expiresAt: row.expires_at
    };
    this.realtime.publishToStation(ctx.organizationId, stationId, 'reader.scan.product', payload);
    this.realtime.publishToSession(ctx.organizationId, session.id, 'reader.scan.product', payload);
    return payload;
  }

  async barcode(
    ctx: RequestContext,
    stationId: string,
    sessionId: string,
    barcode?: string
  ): Promise<Record<string, unknown>> {
    const session = await this.stationSession(ctx, stationId, sessionId, 'awaiting_barcode');
    const normalized = barcode?.trim() || null;
    const result = await this.database.query<{ product: Record<string, unknown> | null }>(
      `UPDATE rfid_reader_scan_sessions SET status='completed',barcode=$2,completed_at=now()
       WHERE id=$1 AND status='awaiting_barcode' AND expires_at>now() RETURNING product`,
      [session.id, normalized]
    );
    if (!result.rows[0]) throw new ValidationFailedError('Sesija više nije aktivna.');
    const payload = {
      sessionId,
      status: 'completed',
      epc: session.epc,
      barcode: normalized,
      product: result.rows[0].product
    };
    this.realtime.publishToStation(ctx.organizationId, stationId, 'reader.scan.completed', payload);
    this.realtime.publishToSession(
      ctx.organizationId,
      session.id,
      'reader.scan.completed',
      payload
    );
    return payload;
  }

  async cancel(ctx: RequestContext, sessionId: string): Promise<void> {
    const result = await this.database.query<SessionRow>(
      `UPDATE rfid_reader_scan_sessions SET status='cancelled',completed_at=now() WHERE id=$1 AND organization_id=$2 AND requester_user_id=$3 AND status IN ('awaiting_epc','awaiting_barcode') RETURNING *`,
      [sessionId, ctx.organizationId, ctx.userId]
    );
    const row = result.rows[0];
    if (row)
      this.publishSessionClosed(
        ctx.organizationId,
        row.station_id,
        sessionId,
        'scan',
        'cancelled',
        row.product?.labelEdits
      );
  }

  /** HTTP fallback for the browser. Realtime can reconnect during a scan, so
   * the requester can always read the persisted result instead of waiting
   * forever for an event that happened before its socket joined the room. */
  async session(ctx: RequestContext, sessionId: string): Promise<Record<string, unknown>> {
    await this.closeInactiveSessions(ctx.organizationId);
    const result = await this.database.query<SessionRow>(
      `SELECT id, station_id, requester_user_id, requester_client_id, status, epc, barcode, product, expires_at
       FROM rfid_reader_scan_sessions
       WHERE id = $1 AND organization_id = $2 AND requester_user_id = $3`,
      [sessionId, ctx.organizationId, ctx.userId]
    );
    const row = result.rows[0];
    if (!row) throw new ValidationFailedError('Sesija očitavanja nije pronađena.');
    return {
      id: row.id,
      stationId: row.station_id,
      status: row.status,
      epc: row.epc,
      barcode: row.barcode,
      product: row.product,
      expiresAt: row.expires_at
    };
  }

  async abortFromStation(ctx: RequestContext, stationId: string, sessionId: string): Promise<void> {
    if (!ctx.deviceId) throw new ValidationFailedError('Reader Station zahteva identitet uređaja.');
    const station = await this.database.query<{ id: string }>(
      `SELECT id FROM rfid_reader_stations WHERE id=$1 AND organization_id=$2 AND device_id=$3`,
      [stationId, ctx.organizationId, ctx.deviceId]
    );
    if (!station.rows[0])
      throw new ValidationFailedError('Ovaj uređaj nije dodeljeni Reader Station.');
    const result = await this.database.query<SessionRow>(
      `UPDATE rfid_reader_scan_sessions SET status='cancelled',completed_at=now()
       WHERE id=$1 AND station_id=$2 AND organization_id=$3 AND status IN ('awaiting_epc','awaiting_barcode') RETURNING *`,
      [sessionId, stationId, ctx.organizationId]
    );
    const row = result.rows[0];
    if (row)
      this.publishSessionClosed(
        ctx.organizationId,
        stationId,
        sessionId,
        'scan',
        'cancelled',
        row.product?.labelEdits
      );
  }

  private async stationSession(
    ctx: RequestContext,
    stationId: string,
    sessionId: string,
    status: ScanStatus
  ): Promise<SessionRow> {
    await this.closeInactiveSessions(ctx.organizationId);
    await this.heartbeat(ctx, stationId);
    const result = await this.database.query<SessionRow>(
      `SELECT * FROM rfid_reader_scan_sessions WHERE id=$1 AND station_id=$2 AND organization_id=$3 AND status=$4 AND expires_at>now()`,
      [sessionId, stationId, ctx.organizationId, status]
    );
    const row = result.rows[0];
    if (!row) throw new ValidationFailedError('Sesija nije aktivna.');
    return row;
  }

  private publishSessionClosed(
    organizationId: string,
    stationId: string,
    sessionId: string,
    kind: 'scan' | 'find',
    status: 'completed' | 'cancelled' | 'expired',
    labelEdits?: unknown
  ): void {
    const payload = { sessionId, status, ...(labelEdits ? { product: { labelEdits } } : {}) };
    const phase = status === 'completed' ? 'completed' : 'cancelled';
    const event = `reader.${kind}.${phase}`;
    this.realtime.publishToStation(organizationId, stationId, event, payload);
    this.realtime.publishToSession(organizationId, sessionId, event, payload);
  }

  private async closeInactiveSessions(
    organizationId: string,
    restart?: { stationId: string; startedBefore: Date }
  ): Promise<void> {
    const status = restart ? 'cancelled' : 'expired';
    const filter = restart ? 'station_id=$3 AND created_at<$4' : 'expires_at<=now()';
    const params = restart
      ? [organizationId, status, restart.stationId, restart.startedBefore]
      : [organizationId, status];
    const scans = await this.database.query<{
      id: string;
      station_id: string;
      label_edits: unknown;
    }>(
      `UPDATE rfid_reader_scan_sessions SET status=$2,completed_at=now()
       WHERE organization_id=$1 AND status IN ('awaiting_epc','awaiting_barcode') AND ${filter}
       RETURNING id,station_id,product->'labelEdits' AS label_edits`,
      params
    );
    const finds = await this.database.query<{
      id: string;
      station_id: string;
      label_edits: unknown;
    }>(
      `UPDATE rfid_reader_find_sessions SET status=$2,completed_at=now()
       WHERE organization_id=$1 AND status='active' AND ${filter}
       RETURNING id,station_id,product->'labelEdits' AS label_edits`,
      params
    );
    for (const row of scans.rows)
      this.publishSessionClosed(
        organizationId,
        row.station_id,
        row.id,
        'scan',
        status,
        row.label_edits
      );
    for (const row of finds.rows)
      this.publishSessionClosed(
        organizationId,
        row.station_id,
        row.id,
        'find',
        status,
        row.label_edits
      );
  }

  private async stationProduct(
    organizationId: string,
    resolved: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    if (
      resolved.found !== true ||
      typeof resolved.productId !== 'string' ||
      typeof resolved.variantId !== 'string'
    )
      return resolved;
    const details = await this.database.query<Record<string, unknown>>(
      `SELECT p.id AS "productId", v.id AS "variantId", p.name, p.slug, v.label_sku AS sku, v.barcode,
              brand.name AS "brandName", v.mpn AS "modelNumber", v.gender, department.slug AS "departmentSlug",
              v.pos_name AS "variantName", v.current_price_amount::double precision AS "priceMinor", v.currency,
              COALESCE(inventory.quantity,0) AS quantity, location.name AS "locationName", zone.name AS "zoneName", bin.name AS "binName",
              media.public_url AS "imageUrl"
       FROM products p JOIN product_variants v ON v.id=$3 AND v.product_id=p.id AND v.organization_id=p.organization_id
       LEFT JOIN brands brand ON brand.id=p.brand_id AND brand.organization_id=p.organization_id AND brand.deleted_at IS NULL
       LEFT JOIN departments department ON department.id=p.department_id AND department.organization_id=p.organization_id AND department.deleted_at IS NULL
       LEFT JOIN inventory_items inventory ON inventory.variant_id=v.id AND inventory.organization_id=p.organization_id AND inventory.deleted_at IS NULL
       LEFT JOIN locations location ON location.id=inventory.location_id
       LEFT JOIN warehouse_zones zone ON zone.id=inventory.zone_id
       LEFT JOIN warehouse_bins bin ON bin.id=inventory.bin_id
       LEFT JOIN LATERAL (SELECT ma.public_url FROM product_media pm JOIN media_assets ma ON ma.id=pm.media_asset_id AND ma.status='ready' WHERE pm.organization_id=p.organization_id AND pm.product_id=p.id ORDER BY pm.is_primary DESC,pm.position LIMIT 1) media ON true
       WHERE p.organization_id=$1 AND p.id=$2 LIMIT 1`,
      [organizationId, resolved.productId, resolved.variantId]
    );
    return details.rows[0] ? { ...resolved, ...details.rows[0] } : resolved;
  }
}
