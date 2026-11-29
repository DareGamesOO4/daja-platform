/** Change button-cell selling units to cells, preserving physical inventory.
 * One old pack of N becomes N cells in the SAME variant/location; no duplicate SKU.
 * Conversion events have a deterministic source ID to reconcile uncertain responses.
 */
const fs = require('node:fs/promises'),
  path = require('node:path'),
  crypto = require('node:crypto'),
  { isDeepStrictEqual: equal } = require('node:util');
async function run({ planPath, reportPath, pool, token, apiBase, organizationId }) {
  if (!pool.listenerCount('error'))
    pool.on('error', () => console.warn('Database connection closed.'));
  const bytes = await fs.readFile(planPath),
    plan = JSON.parse(bytes),
    hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  if (
    claims.org !== organizationId ||
    plan.organizationId !== organizationId ||
    plan.products.length !== 49 ||
    new URL(apiBase).protocol !== 'https:'
  )
    throw Error('Tenant/plan mismatch');
  const api = async (endpoint, body, method = body === undefined ? 'GET' : 'POST') => {
    const r = await fetch(apiBase.replace(/\/$/, '') + endpoint, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60000)
      }),
      raw = await r.text();
    if (!r.ok) {
      const e = Error(endpoint + ' HTTP ' + r.status);
      e.status = r.status;
      throw e;
    }
    if (raw && !r.headers.get('content-type')?.includes('json')) {
      const e = Error('Non JSON response');
      e.status = 502;
      throw e;
    }
    const d = raw ? JSON.parse(raw) : {};
    return d && typeof d === 'object' && 'data' in d ? d.data : d;
  };
  const retry = async (fn) => {
    for (let n = 0; ; n++) {
      try {
        return await fn();
      } catch (e) {
        if (
          n >= 5 ||
          !(
            [409, 429, 500, 502, 503, 504].includes(e.status) ||
            ['57P01', '57P03'].includes(e.code) ||
            e instanceof TypeError ||
            e.name === 'TimeoutError' ||
            /connection terminated|ECONNRESET/i.test(e.message)
          )
        )
          throw e;
        await new Promise((r) => setTimeout(r, Math.min(8000, 500 * 2 ** n)));
      }
    }
  };
  const current = async (p) =>
    (
      await pool.query(
        'SELECT p.name,p.description,p.seo,p.version AS product_version,v.attributes,v.version,v.current_price_amount FROM products p JOIN product_variants v ON v.product_id=p.id AND v.organization_id=p.organization_id WHERE p.organization_id=$1 AND p.id=$2 AND v.id=$3',
        [organizationId, p.productId, p.variantId]
      )
    ).rows[0];
  const baseline = (p, r) => {
    if (!r) throw Error('Missing product');
    const applied = r.attributes._catalog_import?.singleChoiceReview?.planHash === hash;
    if (
      !applied &&
      (!equal(r.attributes, p.expectedAttributes) ||
        Number(r.current_price_amount) !== p.expectedPrice)
    )
      throw Error('Concurrent attributes/price edit ' + p.sku);
    if (
      applied &&
      (!equal(r.attributes._catalog_import.packaging, p.packaging) ||
        Number(r.current_price_amount) !== p.packaging.priceAmount)
    )
      throw Error('Applied price changed ' + p.sku);
    if (
      !(
        r.name === p.expectedName &&
        r.description === p.expectedDescription &&
        equal(r.seo, p.expectedSeo)
      ) &&
      !(r.name === p.name && r.description === p.description && equal(r.seo, p.seo))
    )
      throw Error('Concurrent content edit ' + p.sku);
    return applied;
  };
  for (const p of plan.products) {
    if (p.packaging.priceAmount % 1000) throw Error('Non-rounded price');
    baseline(p, await retry(() => current(p)));
  }
  const choiceProducts = plan.products.filter((p) => p.selectable);
  const oldOrders = (
    await pool.query(
      'SELECT count(*)::int AS count FROM order_items WHERE organization_id=$1 AND variant_id=ANY($2::uuid[])',
      [organizationId, choiceProducts.map((p) => p.variantId)]
    )
  ).rows[0].count;
  if (oldOrders) throw Error('Existing order lines need review before changing stock units');
  const report = {
    planHash: hash,
    startedAt: new Date().toISOString(),
    completed: [],
    conversions: [],
    failures: []
  };
  const save = async () => {
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath + '.tmp', JSON.stringify(report, null, 2));
    await fs.rename(reportPath + '.tmp', reportPath);
  };
  await save();
  await retry(async () => {
    const defs = await api('/spec_keys');
    for (const [key, value] of [
      ['broj_baterija_u_pakovanju', '1 ili 5'],
      ['prodajno_pakovanje', 'Po komadu ili 5 komada']
    ]) {
      const d = defs.find(
        (d) => d.slug === key.replaceAll('_', '-') && d.departmentId === plan.departmentId
      );
      if (!d) throw Error('Missing pack definition');
      if (!d.optionValues.includes(value))
        await api('/spec_keys/' + d.id, { optionValues: [...d.optionValues, value] }, 'PATCH');
    }
    const all = await api('/spec_keys'),
      editor = await api('/specification-editor', {
        action: 'get',
        departmentId: plan.departmentId
      });
    const configuration = structuredClone(editor.configuration);
    for (const key of ['broj_baterija_u_pakovanju', 'prodajno_pakovanje']) {
      const d = all.find(
          (d) => d.slug === key.replaceAll('_', '-') && d.departmentId === plan.departmentId
        ),
        f = configuration.fields.find((f) => f.specId === d.id);
      for (const value of d.optionValues)
        if (!f.options.some((o) => o.value === value)) f.options.push({ value, rules: [] });
    }
    await api('/specification-editor', {
      action: 'configure',
      departmentId: plan.departmentId,
      version: editor.version,
      configuration
    });
  });
  for (const p of plan.products) {
    try {
      await retry(async () => {
        let row = await current(p);
        if (!baseline(p, row)) {
          const attributes = {
            ...row.attributes,
            ...p.specs,
            _translations: { ...row.attributes._translations, en: p.english },
            _catalog_import: {
              ...row.attributes._catalog_import,
              packaging: p.packaging,
              singleChoiceReview: {
                planHash: hash,
                reviewedAt: new Date().toISOString(),
                previousPriceAmount: p.expectedPrice,
                rounding: 'cell_price_to_nearest_10_RSD',
                conversion: p.conversion
              }
            }
          };
          await api(
            '/variants/' + p.variantId,
            {
              attributes,
              currentPriceAmount: p.packaging.priceAmount,
              expectedVersion: Number(row.version)
            },
            'PATCH'
          );
        }
        if (p.conversion) {
          const c = p.conversion,
            b = crypto
              .createHash('sha256')
              .update(hash + p.variantId + c.locationId)
              .digest();
          b[6] = (b[6] & 15) | 64;
          b[8] = (b[8] & 63) | 128;
          const h = b.toString('hex').slice(0, 32),
            sourceId =
              h.slice(0, 8) +
              '-' +
              h.slice(8, 12) +
              '-' +
              h.slice(12, 16) +
              '-' +
              h.slice(16, 20) +
              '-' +
              h.slice(20);
          const events = (
            await pool.query(
              "SELECT quantity_delta FROM inventory_events WHERE organization_id=$1 AND variant_id=$2 AND source_type='battery_pack_to_cell_conversion' AND source_id=$3",
              [organizationId, p.variantId, sourceId]
            )
          ).rows;
          const balance = Number(
            (
              await pool.query(
                'SELECT quantity FROM inventory_balances WHERE organization_id=$1 AND variant_id=$2 AND location_id=$3',
                [organizationId, p.variantId, c.locationId]
              )
            ).rows[0]?.quantity
          );
          if (
            events.length > 1 ||
            (events.length === 1 &&
              (Number(events[0].quantity_delta) !== c.delta || balance !== c.quantity))
          )
            throw Error('Conversion history changed ' + p.sku);
          if (!events.length && c.delta) {
            if (balance !== c.previousQuantity) throw Error('Concurrent stock edit ' + p.sku);
            await api('/inventory/adjustments', {
              variantId: p.variantId,
              locationId: c.locationId,
              quantityDelta: c.delta,
              sourceType: 'battery_pack_to_cell_conversion',
              sourceId,
              metadata: {
                planHash: hash,
                previousUnit: 'pack',
                packSize: c.packSize,
                previousQuantity: c.previousQuantity,
                newUnit: 'cell',
                quantity: c.quantity,
                physicalInventoryUnchanged: true
              }
            });
          }
        }
        row = await current(p);
        baseline(p, row);
        if (row.name !== p.name || row.description !== p.description || !equal(row.seo, p.seo))
          await api(
            '/products/' + p.productId,
            {
              name: p.name,
              description: p.description,
              seo: p.seo,
              expectedVersion: Number(row.product_version)
            },
            'PATCH'
          );
      });
      report.completed.push({
        externalId: p.externalId,
        sku: p.sku,
        priceAmount: p.packaging.priceAmount,
        choices: p.selectable ? [1, 5] : null
      });
      if (p.conversion) report.conversions.push({ variantId: p.variantId, ...p.conversion });
    } catch (e) {
      report.failures.push({ sku: p.sku, error: e.message });
    }
    await save();
    if (report.completed.length % 10 === 0) console.log('Saved ' + report.completed.length + '/49');
  }
  if (report.failures.length)
    throw Error('Incomplete migration: ' + JSON.stringify(report.failures));
  for (const p of plan.products) {
    const r = await retry(() => current(p));
    baseline(p, r);
    if (
      r.name !== p.name ||
      r.description !== p.description ||
      !equal(r.seo, p.seo) ||
      !equal(r.attributes._translations.en, p.english)
    )
      throw Error('Saved content mismatch ' + p.sku);
    if (p.conversion) {
      const q = Number(
        (
          await pool.query(
            'SELECT quantity FROM inventory_balances WHERE organization_id=$1 AND variant_id=$2 AND location_id=$3',
            [organizationId, p.variantId, p.conversion.locationId]
          )
        ).rows[0]?.quantity
      );
      if (q !== p.conversion.quantity) throw Error('Saved stock mismatch ' + p.sku);
    }
  }
  report.success = true;
  report.finishedAt = new Date().toISOString();
  report.physicalInventoryUnchanged = true;
  await save();
  return report;
}
module.exports = { run };
