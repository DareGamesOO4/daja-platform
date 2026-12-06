import { type Database } from '@daja/database';
import type { Logger } from '@daja/observability';
import { AsyncLocalStorage } from 'node:async_hooks';
import { startNumberedSupplierChecks, type SupplierOutcome } from './supplier-queue.js';
import {
  linkelRegularPrice,
  metaPrice,
  priceFromMarkup,
  timezoneRegularPrice
} from './supplier-prices.js';

const supplierDeadline = new AsyncLocalStorage<AbortSignal>();
function supplierSignal(): AbortSignal {
  const deadline = supplierDeadline.getStore();
  return deadline
    ? AbortSignal.any([deadline, AbortSignal.timeout(15000)])
    : AbortSignal.timeout(15000);
}

type Provider = 'ekka' | 'bultime' | 'linkel' | 'milano' | 'timezone' | 'qandq';
type Outcome = SupplierOutcome;

function explicitStock(markup: string): 'in_stock' | 'out_of_stock' | null {
  const metadata = markup
    .match(
      /(?:itemprop=["']availability["'][^>]*(?:href|content)=["'][^"']*schema\.org\/|property=["']product:availability["'][^>]*content=["'])(InStock|OutOfStock|instock|outofstock)/i
    )?.[1]
    ?.toLowerCase();
  if (metadata) return metadata === 'instock' ? 'in_stock' : 'out_of_stock';
  const text = markup
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ');
  if (
    /out of stock|nije na (?:stanju|lageru)|nema na (?:stanju|lageru)|rasprodato|rasprodat|няма(?: в)? наличност|изчерпан|не е наличен/i.test(
      text
    )
  )
    return 'out_of_stock';
  if (/in stock|в наличност|na stanju|na lageru/i.test(text)) return 'in_stock';
  return null;
}

function ekkaProduct(body: string, productId: string): Outcome {
  const head = body.split(/<\/head>/i, 1)[0] ?? '';
  let productName: string | undefined;
  let productReference: string | undefined;
  for (const script of head.matchAll(
    /<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  )) {
    try {
      const parsed: unknown = JSON.parse(script[1]!);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const product = parsed as Record<string, unknown>;
      if (product['@type'] !== 'Product' || typeof product.url !== 'string') continue;
      const path = new URL(product.url).pathname;
      if (!path.startsWith(`/${productId}-`)) continue;
      if (typeof product.name === 'string') productName = product.name.trim();
      if (typeof product.sku === 'string' || typeof product.sku === 'number')
        productReference = String(product.sku).trim();
      break;
    } catch {
      // Other structured data on the page is optional.
    }
  }
  const stockMeta =
    head
      .match(
        /<[^>]*(?:itemprop=["']availability["']|property=["']product:availability["'])[^>]*>/gi
      )
      ?.join(' ') ?? '';
  const availability =
    body.match(
      /<(?:span|div|p)\b(?=[^>]*\bid=["']product-availability["'])(?![^>]*\shidden(?:\s|=|>))[^>]*>([\s\S]*?)<\/(?:span|div|p)>/i
    )?.[1] ?? '';
  // Ekka keeps a product page online while the item is in stock.
  const stockStatus = explicitStock(stockMeta) ?? explicitStock(availability) ?? 'in_stock';
  const result = {
    status: 'available' as const,
    stockStatus,
    ...(productName && { productName }),
    ...(productReference && { productReference })
  };

  const prices =
    body.match(
      /<div\b[^>]*\bclass=["'][^"']*\bjs-product-prices\b[^"']*["'][^>]*>[\s\S]*?(?=<div\b[^>]*\bclass=["'][^"']*\bproduct__actions\b)/i
    )?.[0] ?? '';
  if (/\bclass=["'][^"']*\bekka-b2b-price-lock\b/i.test(body))
    return { ...result, priceRequiresLogin: true };

  const currency = (
    metaPrice(head, 'product:price:currency') ??
    metaPrice(prices, 'priceCurrency') ??
    'RSD'
  ).toUpperCase();
  if (currency !== 'RSD' && currency !== 'EUR') return result;

  const regular = prices.match(
    /<(?:span|s)\b[^>]*\bclass=["'][^"']*\bregular-price\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|s)>/i
  )?.[1];
  const current = metaPrice(head, 'product:price:amount') ?? metaPrice(prices, 'price') ?? '';
  const discounted =
    /\b(?:has-discount|product-discount|discount-percentage|discount-amount)\b/i.test(prices);
  const price =
    regular !== undefined || discounted
      ? priceFromMarkup(regular, currency)
      : /^\d+(?:\.\d+)?$/.test(current)
        ? Number(current)
        : priceFromMarkup(
            prices.match(
              /<span\b[^>]*\bclass=["'][^"']*\bcurrent-price-value\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i
            )?.[1],
            currency
          );
  return price !== null && Number.isFinite(price) && price > 0
    ? { ...result, priceAmount: price, priceCurrency: currency }
    : result;
}

async function ekkaPage(urlValue: string): Promise<Outcome> {
  let url = new URL(urlValue);
  const productPath = /^\/([1-9]\d*)-[^/]+\.html$/i;
  const requestedId = url.pathname.match(productPath)?.[1];
  for (let redirects = 0; redirects < 4; redirects += 1) {
    if (
      url.protocol !== 'https:' ||
      !['ekka.rs', 'www.ekka.rs'].includes(url.hostname.toLowerCase()) ||
      url.port ||
      url.username ||
      url.password
    )
      return { status: 'error' };
    let response: Response;
    try {
      response = await fetch(url, {
        redirect: 'manual',
        signal: supplierSignal(),
        headers: { 'user-agent': 'DajaShop supplier availability check (+https://dajashop.rs)' }
      });
    } catch {
      return { status: 'error', accessFailed: true };
    }
    if (response.status === 404 || response.status === 410) return { status: 'missing' };
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) return { status: 'error', accessFailed: true };
      url = new URL(location, url);
      if (url.pathname === '/' || url.pathname === '/index.php') return { status: 'missing' };
      continue;
    }
    if (!response.ok) return { status: 'error', accessFailed: true };
    if (!(response.headers.get('content-type') ?? '').includes('text/html'))
      return { status: 'error' };
    const body = (await response.text()).slice(0, 500_000);
    if (/<body\b[^>]*\bid=["']pagenotfound["']/i.test(body)) return { status: 'missing' };
    if (
      redirects > 0 &&
      /^\/\d+-[^/]+\/?$/.test(url.pathname) &&
      /<body\b[^>]*\bid=["']category["']/i.test(body)
    )
      return { status: 'missing' };
    const id = url.pathname.match(productPath)?.[1];
    if (requestedId && id && id !== requestedId) return { status: 'missing' };
    const expectedId = requestedId ?? id;
    const pageId = body.match(
      /<input\b(?=[^>]*\bid=["']product_page_product_id["'])[^>]*\bvalue=["'](\d+)["']/i
    )?.[1];
    if (
      !pageId ||
      (expectedId && pageId !== expectedId) ||
      !/<body\b[^>]*\bid=["']product["']/i.test(body)
    )
      return { status: 'error' };
    return ekkaProduct(body, pageId);
  }
  return { status: 'error', accessFailed: true };
}

async function ekkaHomeHealthy(): Promise<boolean> {
  try {
    const response = await fetch('https://ekka.rs/', {
      signal: supplierSignal(),
      headers: { 'user-agent': 'DajaShop supplier availability check (+https://dajashop.rs)' }
    });
    return response.ok && /<body\b[^>]*\bid=["']index["']/i.test(await response.text());
  } catch {
    return false;
  }
}

async function bultimePage(urlValue: string): Promise<Outcome> {
  const productId = new URL(urlValue).searchParams.get('product_id');
  let url = new URL(urlValue);
  for (let redirects = 0; redirects < 4; redirects += 1) {
    if (
      url.protocol !== 'https:' ||
      !['bultime.bg', 'www.bultime.bg'].includes(url.hostname.toLowerCase()) ||
      url.port ||
      url.username ||
      url.password
    )
      return { status: 'error' };
    let response: Response;
    try {
      response = await fetch(url, {
        redirect: 'manual',
        signal: supplierSignal(),
        headers: { 'user-agent': 'DajaShop supplier availability check (+https://dajashop.rs)' }
      });
    } catch {
      return { status: 'error', accessFailed: true };
    }
    if (response.status === 404 || response.status === 410) return { status: 'missing' };
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) return { status: 'error', accessFailed: true };
      url = new URL(location, url);
      if (url.pathname === '/' || url.searchParams.get('route') === 'common/home')
        return { status: 'missing' };
      if (url.searchParams.get('product_id') !== productId) return { status: 'missing' };
      continue;
    }
    if (!response.ok) return { status: 'error', accessFailed: true };
    if (!(response.headers.get('content-type') ?? '').includes('text/html'))
      return { status: 'error' };
    const body = (await response.text()).slice(0, 1_000_000);
    if (
      !body.includes('route-product-product') ||
      !body.includes(`product_id=${productId}`) ||
      !/<h1\b[^>]*>\s*(?:<span[^>]*>)?[^<]+(?:<\/span>)?\s*<\/h1>/i.test(body) ||
      !body.includes('product-model')
    )
      return { status: 'error' };
    const stock = body
      .match(
        /<li\b[^>]*class=["'][^"']*\bproduct-stock\b[^"']*["'][^>]*>[\s\S]*?<span[^>]*>([^<]+)<\/span>/i
      )?.[1]
      ?.trim();
    const offerPrice = body.match(
      /"offers"\s*:\s*\{[\s\S]{0,1200}?"priceCurrency"\s*:\s*"([A-Z]+)"[\s\S]{0,160}?"price"\s*:\s*"?([0-9.]+)/i
    );
    // The structured offer advertises the sale price. Use the regular price
    // from the main product block, not the price-old tags of related products.
    const priceGroup =
      body.match(
        /<div\b[^>]*class=["']product-price-group["'][^>]*>[\s\S]*?<div\b[^>]*class=["']price-group["'][^>]*>([\s\S]*?<\/div>)\s*<\/div>/i
      )?.[1] ?? body;
    const oldPriceTag =
      /<div\b[^>]*\bclass=["'](?:[^"']*\s)?product-price-old(?=\s|["'])[^"']*["'][^>]*>/i.exec(
        priceGroup
      );
    const oldPrice = oldPriceTag
      ? priceGroup.slice(oldPriceTag.index + oldPriceTag[0].length).split('</div>', 1)[0]
      : null;
    const regular = oldPrice
      ?.replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;|&#160;/gi, ' ')
      .match(/([0-9]+(?:\s+[0-9]{3})*(?:[.,][0-9]+)?)\s*(€|&euro;|EUR|лв\.?|BGN)/i);
    const hasDiscount =
      oldPriceTag ||
      /<div\b[^>]*\bclass=["'](?:[^"']*\s)?product-price-new(?=\s|["'])/i.test(priceGroup);
    const priceAmount = regular
      ? Number(regular[1]!.replace(/\s/g, '').replace(',', '.'))
      : !hasDiscount && offerPrice
        ? Number(offerPrice[2])
        : null;
    const priceCurrency = regular
      ? /^(лв|BGN)/i.test(regular[2]!)
        ? 'BGN'
        : 'EUR'
      : !hasDiscount
        ? (offerPrice?.[1] ?? null)
        : null;
    return {
      status: 'available',
      stockStatus:
        stock === 'В наличност' ? 'in_stock' : stock === 'Няма наличност' ? 'out_of_stock' : null,
      priceAmount: priceAmount !== null && Number.isFinite(priceAmount) ? priceAmount : null,
      priceCurrency
    };
  }
  return { status: 'error', accessFailed: true };
}

async function linkelPage(urlValue: string): Promise<Outcome> {
  let url = new URL(urlValue);
  for (let redirects = 0; redirects < 4; redirects += 1) {
    if (
      url.protocol !== 'https:' ||
      !['linkel.rs', 'www.linkel.rs'].includes(url.hostname.toLowerCase()) ||
      url.port ||
      url.username ||
      url.password
    )
      return { status: 'error', message: 'Linkel je preusmerio na drugu adresu.' };
    let response: Response;
    try {
      response = await fetch(url, {
        redirect: 'manual',
        signal: supplierSignal(),
        headers: { 'user-agent': 'DajaShop supplier availability check (+https://dajashop.rs)' }
      });
      if (response.status === 428) {
        // Retry once with browser headers when Linkel rejects the service request.
        response = await fetch(url, {
          redirect: 'manual',
          signal: supplierSignal(),
          headers: {
            'user-agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'sr-RS,sr;q=0.9,en;q=0.8'
          }
        });
      }
    } catch {
      return {
        status: 'error',
        accessFailed: true,
        message: 'Server trenutno ne može da pristupi Linkel sajtu.'
      };
    }
    if (response.status === 404 || response.status === 410) return { status: 'missing' };
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location)
        return {
          status: 'error',
          accessFailed: true,
          message: 'Linkel je vratio preusmerenje bez adrese.'
        };
      url = new URL(location, url);
      if (
        url.pathname === '/' ||
        url.pathname === '/sr/' ||
        url.pathname.includes('controller=404')
      )
        return { status: 'missing' };
      continue;
    }
    if (!response.ok)
      return {
        status: 'error',
        accessFailed: true,
        message: `Linkel je serveru vratio HTTP ${response.status}.`
      };
    if (!(response.headers.get('content-type') ?? '').includes('text/html'))
      return { status: 'error', message: 'Linkel nije vratio HTML stranicu.' };
    const body = (await response.text()).slice(0, 1_000_000);
    // Linkel's canonical tag and product-id class are not stable across
    // templates. The product body marker is stable, so do not reject a valid
    // product merely because those optional HTML details changed.
    const hasProductBody = /<body\b[^>]*\bid=["']product["']/i.test(body);
    if (!hasProductBody)
      return { status: 'error', message: 'Linkel stranica nema očekivanu oznaku proizvoda.' };
    const visible = body
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ');
    const stockStatus = /Nije na stanju/i.test(visible)
      ? 'out_of_stock'
      : /Na stanju/i.test(visible)
        ? 'in_stock'
        : null;
    return {
      status: 'available',
      stockStatus,
      priceAmount: linkelRegularPrice(body),
      priceCurrency: 'RSD'
    };
  }
  return { status: 'error', accessFailed: true, message: 'Linkel je vratio previše preusmerenja.' };
}

async function additionalPage(provider: 'milano' | 'timezone', urlValue: string): Promise<Outcome> {
  const domains = {
    milano: ['milanogroup.eu', 'www.milanogroup.eu'],
    timezone: ['timezone-bg.com', 'www.timezone-bg.com']
  };
  let url = new URL(urlValue);
  for (let redirects = 0; redirects < 4; redirects += 1) {
    if (
      url.protocol !== 'https:' ||
      !domains[provider].includes(url.hostname.toLowerCase()) ||
      url.port ||
      url.username ||
      url.password
    )
      return { status: 'error' };
    let response: Response;
    try {
      response = await fetch(url, {
        redirect: 'manual',
        signal: supplierSignal(),
        headers: { 'user-agent': 'DajaShop supplier availability check (+https://dajashop.rs)' }
      });
    } catch {
      return {
        status: 'error',
        accessFailed: true,
        message: 'Server trenutno ne može da pristupi sajtu dobavljača.'
      };
    }
    if (response.status === 404 || response.status === 410) return { status: 'missing' };
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) return { status: 'error', accessFailed: true };
      url = new URL(location, url);
      if (
        provider === 'timezone' &&
        (url.protocol !== 'https:' ||
          !domains.timezone.includes(url.hostname.toLowerCase()) ||
          url.port ||
          url.username ||
          url.password)
      ) {
        return { status: 'error', accessFailed: true };
      }
      if (url.pathname === '/') return { status: 'missing' };
      continue;
    }
    if (!response.ok)
      return {
        status: 'error',
        accessFailed: true,
        message: `Dobavljač je serveru vratio HTTP ${response.status}.`
      };
    if (!(response.headers.get('content-type') ?? '').includes('text/html'))
      return { status: 'error' };
    const body = (await response.text()).slice(0, 1_000_000);
    if (provider === 'milano') {
      const stock = metaPrice(body, 'product:availability')?.toLowerCase();
      if (!stock) return { status: 'error' };
      const price = metaPrice(body, 'product:price:amount');
      const mainPrice = body.match(
        /<(?:div|p)\b[^>]*class=["'](?:pop-price|price)["'][^>]*>([\s\S]*?)<\/(?:div|p)>/i
      )?.[1];
      const regular = mainPrice?.match(/<del\b[^>]*>([\s\S]*?)<\/del>/i)?.[1];
      const discounted =
        /\b(?:on-sale|sale)\b/.test(body.match(/<body\b[^>]*>/i)?.[0] ?? '') ||
        /<(?:del|ins)\b/i.test(mainPrice ?? '');
      const priceAmount =
        priceFromMarkup(regular, 'EUR') ??
        (!discounted && price && Number.isFinite(Number(price)) ? Number(price) : null);
      return {
        status: 'available',
        stockStatus:
          stock === 'instock' ? 'in_stock' : stock === 'outofstock' ? 'out_of_stock' : null,
        priceAmount,
        priceCurrency: 'EUR'
      };
    }
    if (!/itemprop=["']availability["']/.test(body)) return { status: 'error' };
    const priceAmount = timezoneRegularPrice(body);
    const stock = body.match(
      /itemprop=["']availability["'][^>]*href=["'][^"']*schema\.org\/(InStock|OutOfStock)/i
    )?.[1];
    return {
      status: 'available',
      stockStatus:
        stock === 'InStock' ? 'in_stock' : stock === 'OutOfStock' ? 'out_of_stock' : null,
      priceAmount,
      priceCurrency: 'EUR'
    };
  }
  return { status: 'error', accessFailed: true };
}

async function homeHealthy(provider: Provider): Promise<boolean> {
  if (provider === 'ekka') return ekkaHomeHealthy();
  if (provider === 'qandq') return false;
  if (provider === 'milano' || provider === 'timezone') {
    const home = provider === 'milano' ? 'https://milanogroup.eu/' : 'https://timezone-bg.com/';
    try {
      const response = await fetch(home, { signal: supplierSignal() });
      return response.ok && (await response.text()).includes('<html');
    } catch {
      return false;
    }
  }
  if (provider === 'linkel') {
    try {
      const response = await fetch('https://www.linkel.rs/sr/', {
        signal: supplierSignal(),
        headers: { 'user-agent': 'DajaShop supplier availability check (+https://dajashop.rs)' }
      });
      return response.ok && (await response.text()).includes('LINK Electronics');
    } catch {
      return false;
    }
  }
  try {
    const response = await fetch('https://bultime.bg/index.php?route=common/home', {
      signal: supplierSignal(),
      headers: { 'user-agent': 'DajaShop supplier availability check (+https://dajashop.rs)' }
    });
    return response.ok && (await response.text()).includes('route-common-home');
  } catch {
    return false;
  }
}

export async function checkSupplierPage(
  provider: string,
  url: string,
  signal: AbortSignal
): Promise<Outcome> {
  if (provider === 'qandq') return { status: 'error', message: 'Stilius proverava DAJA Studio.' };
  return supplierDeadline.run(signal, () =>
    provider === 'ekka'
      ? ekkaPage(url)
      : provider === 'bultime'
        ? bultimePage(url)
        : provider === 'linkel'
          ? linkelPage(url)
          : additionalPage(provider as 'milano' | 'timezone', url)
  );
}
export async function checkSupplierHome(provider: string, signal: AbortSignal): Promise<boolean> {
  return supplierDeadline.run(signal, () => homeHealthy(provider as Provider));
}

export async function previewSupplierLink(
  provider: Provider,
  url: string
): Promise<Outcome | { status: 'unverified'; message?: string }> {
  const result = await checkSupplierPage(provider, url, AbortSignal.timeout(60_000));
  if (provider === 'bultime') return result;
  // A failed fetch or an unfamiliar supplier response cannot establish that
  // the product URL is invalid. Keep the saved link eligible for later checks.
  return result.status === 'error'
    ? { status: 'unverified', ...(result.message ? { message: result.message } : {}) }
    : result;
}

export function startSupplierChecks(database: Database, logger: Logger): () => void {
  return startNumberedSupplierChecks(database, logger, {
    page: checkSupplierPage,
    home: checkSupplierHome
  });
}
