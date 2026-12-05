export function isExternalPhoneBrowser(userAgent) {
  return /iPhone|iPod|Android.*Mobile/i.test(userAgent) && !/\bLine\//i.test(userAgent);
}

export function liffAppUrl(liffId, { pathname, search, hash }) {
  // The configured LIFF endpoint already supplies /liff/.
  const path = pathname.replace(/^\/liff(?=\/|$)/, '');
  return `https://liff.line.me/${liffId}${path === '/' ? '' : path}${search}${hash}`;
}
