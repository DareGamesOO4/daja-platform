export const stiliusOrigin = 'https://stiliusltd.com';

export function isStiliusSite(url: URL): boolean {
  return (
    !url.username &&
    !url.password &&
    [stiliusOrigin, 'https://www.stiliusltd.com'].includes(url.origin)
  );
}

export function stiliusProductUrl(url: URL | null): string | null {
  if (!url || url.username || url.password || url.pathname !== '/product.php') return null;
  const legacy = ['https://qandq-casio.com', 'https://www.qandq-casio.com'].includes(url.origin);
  if (!isStiliusSite(url) && !legacy) return null;
  const ids = url.searchParams.getAll('id');
  return ids.length === 1 && /^[1-9]\d*$/.test(ids[0]!)
    ? stiliusOrigin + '/product.php?id=' + ids[0]
    : null;
}
