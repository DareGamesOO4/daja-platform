import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Browser, BrowserContext, Page, Response as BrowserResponse } from 'playwright-core';
import { z } from 'zod';
import type { SupplierOutcome } from '../apps/api/src/supplier-queue.js';
import { priceFromMarkup } from '../apps/api/src/supplier-prices.js';
import { isStiliusSite, stiliusOrigin, stiliusProductUrl } from '../apps/api/src/stilius-url.js';

const home = stiliusOrigin + '/index.php';
const jobSchema = z.discriminatedUnion('kind', [
  z.object({ token: z.uuid(), kind: z.literal('health') }),
  z.object({ token: z.uuid(), kind: z.literal('product'), url: z.url() })
]);
const accessError = {
  status: 'error',
  accessFailed: true,
  message: 'Studio nije učitao Stilius stranicu.'
} as const;
const parseError = {
  status: 'error',
  accessFailed: false,
  message: 'Studio nije potvrdio cenu ili stanje Stilius artikla.'
} as const;
type Api = (route: string, payload: unknown, signal: AbortSignal) => Promise<Response>;

function browserPath() {
  return [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
    .filter((folder): folder is string => Boolean(folder))
    .flatMap((folder) => [
      join(folder, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(folder, 'Google', 'Chrome', 'Application', 'chrome.exe')
    ])
    .find(existsSync);
}

async function readPage(page: Page, target: string, expected: (url: URL) => boolean) {
  let status: number | undefined;
  const capture = (response: BrowserResponse) => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
      status = expected(new URL(response.url())) ? response.status() : undefined;
    }
  };
  page.on('response', capture);
  try {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 12_000 });
    await page.waitForURL(expected, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    return status;
  } finally {
    page.off('response', capture);
  }
}

async function readProduct(page: Page, productUrl: string): Promise<SupplierOutcome> {
  const status = await readPage(
    page,
    productUrl,
    (url) => isStiliusSite(url) && stiliusProductUrl(url) === productUrl
  );
  if (status === 404 || status === 410) return { status: 'missing' };
  if (status !== 200) return accessError;
  await page
    .locator('#product_info h1.product-title')
    .waitFor({ state: 'attached', timeout: 10_000 });
  const offer = await page.evaluate((expectedUrl) => {
    const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    const product = document.querySelector('#product_info');
    if (!canonical || canonical.href !== expectedUrl || !product?.querySelector('h1.product-title'))
      return null;

    const stock = product.querySelector('.product-stock');
    const pricing = product.querySelector('.product-pricing');
    const regular =
      pricing?.querySelector('.product-old-price, del, s') ??
      pricing?.querySelector('.product-price');
    return {
      stockStatus: stock?.classList.contains('is-available')
        ? ('in_stock' as const)
        : stock?.classList.contains('is-unavailable')
          ? ('out_of_stock' as const)
          : null,
      regularPrice: regular?.textContent?.trim()
    };
  }, productUrl);
  if (!offer) return parseError;
  const price = priceFromMarkup(offer.regularPrice, 'EUR');
  const priceAmount = price !== null && price > 0 && price <= 100_000_000 ? price : null;
  if (!offer.stockStatus || priceAmount === null) return parseError;
  return { status: 'available', stockStatus: offer.stockStatus, priceAmount, priceCurrency: 'EUR' };
}

async function check(page: Page, job: z.infer<typeof jobSchema>): Promise<SupplierOutcome> {
  if (job.kind === 'product') {
    const productUrl = stiliusProductUrl(URL.parse(job.url));
    return productUrl ? readProduct(page, productUrl) : parseError;
  }
  if (
    (await readPage(
      page,
      home,
      (url) => isStiliusSite(url) && ['/', '/index.php'].includes(url.pathname)
    )) !== 200
  ) {
    return accessError;
  }
  const productLinks = page.locator('a[href*="product.php?id="]');
  await productLinks.first().waitFor({ state: 'attached', timeout: 10_000 });
  const links = await productLinks.evaluateAll((anchors) =>
    anchors.slice(0, 40).map((anchor) => (anchor as HTMLAnchorElement).href)
  );
  const sample = links.map((url) => stiliusProductUrl(URL.parse(url))).find(Boolean);
  return sample ? readProduct(page, sample) : parseError;
}

export async function runLocalStilius(
  api: Api,
  shutdown: AbortSignal,
  setStatus: (status: string) => void
) {
  const executablePath = browserPath();
  if (!executablePath) {
    setStatus('Potreban je Microsoft Edge ili Google Chrome.');
    return;
  }
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let lastJob = 0;
  const close = async () => {
    const active = browser;
    browser = undefined;
    context = undefined;
    await active?.close().catch(() => {});
  };
  shutdown.addEventListener('abort', () => void close(), { once: true });
  try {
    while (!shutdown.aborted) {
      let wait = 15_000;
      try {
        if (browser && Date.now() - lastJob > 60_000) await close();
        const claim = await api(
          'stilius/claim',
          { catalogHost: new URL(home).hostname, waitForWork: true },
          shutdown
        );
        if (claim.status === 204) {
          if (claim.headers.has('X-Daja-Supplier-Waited')) wait = 0;
          setStatus('Čeka posao');
        } else {
          const payload: unknown = await claim.json();
          const job = jobSchema.parse(
            payload && typeof payload === 'object' && 'data' in payload
              ? (payload.data ?? payload)
              : payload
          );
          lastJob = Date.now();
          setStatus(
            job.kind === 'health' ? 'Proverava pristup sajtu' : 'Čita cenu i stanje artikla'
          );
          if (!browser?.isConnected() || !context) {
            try {
              await close();
              const { chromium } = await import('playwright-core');
              browser = await chromium.launch({
                executablePath,
                headless: true,
                chromiumSandbox: true,
                timeout: 12_000
              });
              context = await browser.newContext({
                serviceWorkers: 'block',
                acceptDownloads: false
              });
              await context.route('**/*', (route) =>
                isStiliusSite(new URL(route.request().url())) &&
                !['image', 'font', 'media'].includes(route.request().resourceType())
                  ? route.continue()
                  : route.abort()
              );
            } catch {
              await close();
              // Leave the job queued for the other Studio if this PC cannot start a browser.
              setStatus('Ovaj računar ne može da pokrene pregledač za Stilius.');
              await delay(120_000, undefined, { signal: shutdown }).catch(() => {});
              continue;
            }
          }
          shutdown.throwIfAborted();
          const page = await context.newPage();
          let outcome: SupplierOutcome;
          try {
            outcome = await check(page, job);
          } catch {
            outcome = accessError;
          } finally {
            await page.close().catch(() => {});
          }
          await api(
            'stilius/complete',
            { token: job.token, outcome, duration: Date.now() - lastJob },
            shutdown
          );
          setStatus(
            outcome.status === 'error'
              ? (outcome.message ?? 'Provera nije uspela')
              : 'Rezultat poslat'
          );
          wait = 6_000;
        }
      } catch {
        if (!shutdown.aborted) setStatus('Čeka vezu sa DAJA redom za Stilius');
      }
      await delay(wait, undefined, { signal: shutdown }).catch(() => {});
    }
  } finally {
    await close();
  }
}
