import { Resolver } from 'node:dns/promises';
import { AppError } from '@daja/security';

const emailPattern =
  /^(?:[a-z0-9_%+'-]+\.)*[a-z0-9_%+'-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const reachable = new Map<string, number>();

function dnsCode(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code;
}

// Only the domain leaves the application. Uncertain DNS results must not prevent checkout.
async function acceptsMail(domain: string): Promise<boolean | undefined> {
  const resolver = new Resolver({ timeout: 650, tries: 1 });
  const deadline = setTimeout(() => resolver.cancel(), 1200);
  try {
    const mx = await resolver.resolveMx(domain).catch((error: unknown) => {
      if (dnsCode(error) === 'ENODATA') return [];
      throw error;
    });
    // A single null MX explicitly rejects mail. With no MX, SMTP falls back to A/AAAA.
    if (mx.length)
      return !(
        mx.length === 1 &&
        mx[0]?.priority === 0 &&
        (!mx[0].exchange || mx[0].exchange === '.')
      );
    const addresses = await Promise.allSettled([
      resolver.resolve4(domain),
      resolver.resolve6(domain)
    ]);
    if (addresses.some((result) => result.status === 'fulfilled' && result.value.length))
      return true;
    if (
      addresses.some(
        (result) =>
          result.status === 'rejected' &&
          !['ENODATA', 'ENOTFOUND'].includes(dnsCode(result.reason) ?? '')
      )
    )
      return undefined;
    return false;
  } catch (error) {
    return dnsCode(error) === 'ENOTFOUND' ? false : undefined;
  } finally {
    clearTimeout(deadline);
  }
}

export async function storefrontEmailError(value: unknown): Promise<AppError | undefined> {
  const email = typeof value === 'string' ? value.trim() : '';
  const invalid = () =>
    new AppError('EMAIL_ADDRESS_INVALID', 'Unesite postojeću email adresu.', 422);
  if (email.length > 254 || !emailPattern.test(email) || email.indexOf('@') > 64) return invalid();
  const domain = email.slice(email.indexOf('@') + 1).toLowerCase();
  if ((reachable.get(domain) ?? 0) > Date.now()) return;
  const accepted = await acceptsMail(domain);
  if (accepted === false) return invalid();
  if (accepted) {
    if (reachable.size >= 512) reachable.clear();
    reachable.set(domain, Date.now() + 300_000);
  }
}

export async function requireStorefrontEmail(value: string) {
  const error = await storefrontEmailError(value);
  if (error) throw error;
}
