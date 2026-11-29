/** Owner-directed pack groups and fixed five-cell zinc-air selling units.
 * Fresh snapshot -> reviewed plan -> versioned staff API updates.
 * Inventory keeps the original physical count: five-cell packs + loose remainder.
 */
const fs = require('node:fs/promises'),
  crypto = require('node:crypto'),
  { isDeepStrictEqual: equal } = require('node:util');
async function build(snapshotPath, planPath) {
  const s = JSON.parse(await fs.readFile(snapshotPath));
  if (s.products.length !== 49 || s.items.length) throw Error('Unexpected/serialized inventory');
  const byId = (id) => {
    const p = s.products.find((p) => p.external_id === 'LINKEL-' + id);
    if (!p) throw Error('Missing battery ' + id);
    return p;
  };
  const groups = [
    { name: 'AA LR6 — 2, 4 ili 40 komada', ids: [7843, 7844, 7845] },
    { name: 'AAA LR03 — 2, 4 ili 40 komada', ids: [7841, 7851, 7842] },
    { name: 'Ni-MH AA — punjive baterije', ids: [7849, 7850] },
    { name: 'Ni-MH AAA — zasebna grupa', ids: [7848] }
  ].map((g) => ({ name: g.name, memberIds: g.ids.map((id) => byId(id).id) }));
  const products = [8192, 8193, 8195, 8432].map((id) => {
    const p = byId(id),
      old = p.attributes._catalog_import.packaging,
      balances = s.balances.filter((b) => b.variant_id === p.variant_id);
    if (
      p.attributes.hemijski_sastav_baterije !== 'Cink-vazduh' ||
      old.quantity !== 1 ||
      !equal(old.selectableQuantities, [1, 5]) ||
      balances.length !== 1
    )
      throw Error('Unexpected zinc baseline');
    const balance = balances[0],
      quantity = Math.floor(balance.quantity / 5),
      remainder = balance.quantity % 5;
    const packaging = {
      ...old,
      quantity: 5,
      kind: 'pack',
      regularPriceAmount: old.listUnitPriceAmount * 5,
      priceAmount: old.listUnitPriceAmount * 5,
      stockUnit: 'five_cell_pack',
      looseCellRemainder: remainder
    };
    delete packaging.selectableQuantities;
    let paragraphs = p.description.split('\n').filter(Boolean);
    paragraphs[0] = paragraphs[0].replace(/(?:Izbor: )?1 ili 5 komada\./, 'Pakovanje: 5 komada.');
    paragraphs = paragraphs.filter(
      (t) => !t.startsWith('Možete kupiti jednu bateriju ili 5 komada.')
    );
    paragraphs.push(
      'Prodaje se isključivo pakovanje od 5 baterija. Prikazana cena odnosi se na svih 5 komada. Fabrički blister na fotografiji sadrži 6 ćelija; prodajna količina ovog artikla je 5.'
    );
    const english = { ...p.attributes._translations.en };
    english.name = english.name.replace(' — 1 or 5 batteries', ' — 5 piece pack');
    let en = english.description.split('\n').filter(Boolean);
    en[0] = en[0].replace('Choose 1 or 5 batteries.', 'Pack of 5 batteries.');
    en = en.filter((t) => !t.startsWith('Buy one battery or 5 batteries.'));
    en.push(
      'Sold only as a pack of 5 batteries. The displayed price covers all five. The original factory blister in the photo contains 6 cells; this item is sold in quantities of 5.'
    );
    english.description = en.join('\n');
    english.metaDescription = en[0];
    if (paragraphs[0].length > 160 || en[0].length > 160) throw Error('SEO intro too long');
    return {
      productId: p.id,
      variantId: p.variant_id,
      sku: p.sku,
      externalId: p.external_id,
      expectedName: p.name,
      expectedDescription: p.description,
      expectedSeo: p.seo,
      expectedPrice: Number(p.current_price_amount),
      expectedAttributes: p.attributes,
      name: p.name.replace(' — 1 ili 5 komada', ' — pakovanje 5 komada'),
      description: paragraphs.join('\n'),
      seo: { ...p.seo, metaDescription: paragraphs[0] },
      english,
      packaging,
      conversion: {
        locationId: balance.location_id,
        previousQuantity: balance.quantity,
        quantity,
        remainder,
        delta: quantity - balance.quantity
      }
    };
  });
  const plan = {
    schemaVersion: 1,
    organizationId: s.organizationId,
    departmentId: s.products[0].department_id,
    groups,
    products
  };
  await fs.writeFile(planPath, JSON.stringify(plan, null, 2));
  return plan;
}
async function run({ planPath, reportPath, pool, token, apiBase, organizationId }) {
  if (!pool.listenerCount('error'))
    pool.on('error', () => console.warn('Database connection closed.'));
  const bytes = await fs.readFile(planPath),
    plan = JSON.parse(bytes),
    hash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (
    JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).org !== organizationId ||
    plan.organizationId !== organizationId ||
    plan.products.length !== 4 ||
    plan.groups.length !== 4 ||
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
            e.name === 'TimeoutError'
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
    const applied = r.attributes._catalog_import?.zincFiveReview?.planHash === hash;
    if (
      !applied &&
      (!equal(r.attributes, p.expectedAttributes) ||
        Number(r.current_price_amount) !== p.expectedPrice)
    )
      throw Error('Concurrent price/attribute edit');
    if (
      applied &&
      (!equal(r.attributes._catalog_import.packaging, p.packaging) ||
        Number(r.current_price_amount) !== p.packaging.priceAmount)
    )
      throw Error('Applied price changed');
    if (
      !(
        r.name === p.expectedName &&
        r.description === p.expectedDescription &&
        equal(r.seo, p.expectedSeo)
      ) &&
      !(r.name === p.name && r.description === p.description && equal(r.seo, p.seo))
    )
      throw Error('Concurrent text edit');
    return applied;
  };
  for (const p of plan.products) baseline(p, await retry(() => current(p)));
  if (
    (
      await pool.query(
        'SELECT count(*)::int AS count FROM order_items WHERE organization_id=$1 AND variant_id=ANY($2::uuid[])',
        [organizationId, plan.products.map((p) => p.variantId)]
      )
    ).rows[0].count
  )
    throw Error('Review historical zinc order units first');
  const report = { planHash: hash, startedAt: new Date().toISOString(), products: [], groups: [] };
  const save = () => fs.writeFile(reportPath, JSON.stringify(report, null, 2));
  await save();
  for (const p of plan.products) {
    await retry(async () => {
      let r = await current(p);
      if (!baseline(p, r)) {
        const attributes = {
          ...r.attributes,
          broj_baterija_u_pakovanju: '5',
          prodajno_pakovanje: 'Pakovanje',
          _translations: { ...r.attributes._translations, en: p.english },
          _catalog_import: {
            ...r.attributes._catalog_import,
            packaging: p.packaging,
            zincFiveReview: {
              planHash: hash,
              reviewedAt: new Date().toISOString(),
              conversion: p.conversion,
              physicalCellCountUnchanged: true
            }
          }
        };
        await api(
          '/variants/' + p.variantId,
          {
            attributes,
            currentPriceAmount: p.packaging.priceAmount,
            expectedVersion: Number(r.version)
          },
          'PATCH'
        );
      }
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
          "SELECT quantity_delta FROM inventory_events WHERE organization_id=$1 AND variant_id=$2 AND source_type='zinc_cells_to_five_pack' AND source_id=$3",
          [organizationId, p.variantId, sourceId]
        )
      ).rows;
      const quantity = Number(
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
          (Number(events[0].quantity_delta) !== c.delta || quantity !== c.quantity))
      )
        throw Error('Conversion changed');
      if (!events.length && c.delta) {
        if (quantity !== c.previousQuantity) throw Error('Concurrent stock change');
        await api('/inventory/adjustments', {
          variantId: p.variantId,
          locationId: c.locationId,
          quantityDelta: c.delta,
          sourceType: 'zinc_cells_to_five_pack',
          sourceId,
          metadata: {
            planHash: hash,
            previousUnit: 'cell',
            newUnit: 'five_cell_pack',
            previousQuantity: c.previousQuantity,
            quantity: c.quantity,
            looseCellRemainder: c.remainder,
            physicalCellCountUnchanged: c.previousQuantity === c.quantity * 5 + c.remainder
          }
        });
      }
      r = await current(p);
      baseline(p, r);
      if (r.name !== p.name || r.description !== p.description || !equal(r.seo, p.seo))
        await api(
          '/products/' + p.productId,
          {
            name: p.name,
            description: p.description,
            seo: p.seo,
            expectedVersion: Number(r.product_version)
          },
          'PATCH'
        );
    });
    report.products.push({ sku: p.sku, priceAmount: p.packaging.priceAmount, ...p.conversion });
    await save();
  }
  for (const group of plan.groups) {
    const saved = await retry(async () => {
      let overview = await api('/admin/variant-groups');
      let existing = overview.groups.find(
        (g) =>
          g.kind === 'custom' &&
          g.memberIds.length === group.memberIds.length &&
          group.memberIds.every((id) => g.memberIds.includes(id))
      );
      if (!existing) {
        const candidates = overview.groups.filter(
          (g) => g.kind === 'custom' && g.memberIds.some((id) => group.memberIds.includes(id))
        );
        if (
          candidates.length > 1 ||
          candidates.some((g) => g.memberIds.some((id) => !group.memberIds.includes(id)))
        )
          throw Error('Review conflicting custom groups');
        existing = candidates[0];
        await api('/admin/variant-groups', {
          key: existing?.key || null,
          expectedRevision: overview.revision,
          expectedCatalogRevision: overview.catalogRevision,
          internalName: group.name,
          followAuto: false,
          editMembers: true,
          memberIds: group.memberIds,
          removedIds: []
        });
        overview = await api('/admin/variant-groups');
        existing = overview.groups.find(
          (g) =>
            g.kind === 'custom' &&
            g.memberIds.length === group.memberIds.length &&
            group.memberIds.every((id) => g.memberIds.includes(id))
        );
      }
      if (!existing) throw Error('Group not saved');
      return { name: group.name, key: existing.key, memberIds: existing.memberIds };
    });
    report.groups.push(saved);
    await save();
  }
  for (const p of plan.products) {
    const r = await retry(() => current(p));
    baseline(p, r);
    const q = Number(
      (
        await pool.query(
          'SELECT quantity FROM inventory_balances WHERE organization_id=$1 AND variant_id=$2 AND location_id=$3',
          [organizationId, p.variantId, p.conversion.locationId]
        )
      ).rows[0]?.quantity
    );
    if (
      q !== p.conversion.quantity ||
      r.name !== p.name ||
      r.description !== p.description ||
      !equal(r.seo, p.seo) ||
      !equal(r.attributes._translations.en, p.english) ||
      r.attributes.broj_baterija_u_pakovanju !== '5'
    )
      throw Error('Saved zinc mismatch');
  }
  report.success = true;
  report.finishedAt = new Date().toISOString();
  await save();
  return report;
}
module.exports = { build, run };
