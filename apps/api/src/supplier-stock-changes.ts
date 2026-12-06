import type pg from 'pg';

export const CHANGE_KINDS = ['restocked', 'sold_out', 'first'] as const;
export type StockChangeKind = (typeof CHANGE_KINDS)[number];
type StockLevel = 'in_stock' | 'out_of_stock';
export interface StockChangePage {
  restocked: number;
  soldOut: number;
  first: number;
  hasMore: boolean;
  items: {
    id: string;
    productId: string;
    productName: string;
    providerCode: string;
    kind: StockChangeKind;
    stock: StockLevel;
    previousStock: StockLevel | null;
    changedAt: string;
    seen: boolean;
  }[];
}

export async function supplierStockChanges(
  pool: pg.Pool,
  org: string,
  user: string,
  kind?: StockChangeKind,
  before?: string,
  reviewed = false
) {
  const result = await pool.query<StockChangePage>(
    `WITH changes AS NOT MATERIALIZED (
      SELECT e.id,e.stock,e.previous_stock AS "previousStock",e.changed_at AS "changedAt",
        p.id AS "productId",p.name AS "productName",l.provider_code AS "providerCode",
        CASE WHEN e.previous_stock IS NULL THEN 'first' WHEN e.stock='in_stock' THEN 'restocked' ELSE 'sold_out' END AS kind,
        r.change_id IS NOT NULL AS seen
      FROM supplier_stock_changes e
      JOIN supplier_product_links l ON l.id=e.link_id AND l.organization_id=e.organization_id
      JOIN products p ON p.id=l.product_id AND p.organization_id=e.organization_id AND p.deleted_at IS NULL
      LEFT JOIN supplier_stock_change_reads r ON r.change_id=e.id AND r.user_id=$2
      WHERE e.organization_id=$1
    ), page AS (
      SELECT * FROM changes WHERE seen=$5 AND ($3::text IS NULL OR kind=$3) AND ($4::bigint IS NULL OR id<$4)
      ORDER BY id DESC LIMIT 21
    )
    SELECT count(*) FILTER(WHERE NOT seen AND kind='restocked')::int AS restocked,
      count(*) FILTER(WHERE NOT seen AND kind='sold_out')::int AS "soldOut",
      count(*) FILTER(WHERE NOT seen AND kind='first')::int AS first,
      (SELECT COALESCE(jsonb_agg(to_jsonb(t)||jsonb_build_object('id',t.id::text) ORDER BY t.id DESC),'[]'::jsonb)
       FROM (SELECT * FROM page ORDER BY id DESC LIMIT 20) t) AS items,
      (SELECT count(*)>20 FROM page) AS "hasMore"
    FROM changes`,
    [org, user, kind ?? null, before ?? null, reviewed]
  );
  return result.rows[0];
}

export async function markSupplierChangesRead(
  pool: pg.Pool,
  org: string,
  user: string,
  ids: string[]
) {
  await pool.query(
    `WITH marked AS (INSERT INTO supplier_stock_change_reads(change_id,user_id)
     SELECT id,$2 FROM supplier_stock_changes WHERE organization_id=$1 AND id=ANY($3::bigint[])
     ON CONFLICT DO NOTHING RETURNING change_id)
     SELECT pg_notify('daja_supplier_stock_inbox',($1::uuid)::text) WHERE EXISTS (SELECT 1 FROM marked)`,
    [org, user, ids]
  );
}
