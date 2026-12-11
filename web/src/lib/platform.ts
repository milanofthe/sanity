export function isWebKitGTK(): boolean {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  return /Linux/.test(ua) && /AppleWebKit/.test(ua) && !/Chrom(e|ium)|Android/.test(ua);
}
