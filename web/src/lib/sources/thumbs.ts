export const THUMB_MAX = 128;

export function unpackThumbs(buffer: ArrayBuffer): Map<string, ArrayBuffer> {
  const out = new Map<string, ArrayBuffer>();
  const view = new DataView(buffer);
  const text = new TextDecoder();
  let at = 0;
  if (buffer.byteLength < 4) return out;
  const count = view.getUint32(at, true);
  at += 4;
  for (let i = 0; i < count && at + 8 <= buffer.byteLength; i++) {
    const pathLen = view.getUint32(at, true);
    const dataLen = view.getUint32(at + 4, true);
    at += 8;
    if (at + pathLen + dataLen > buffer.byteLength) break;
    const path = text.decode(new Uint8Array(buffer, at, pathLen));
    at += pathLen;
    if (dataLen > 0) out.set(path, buffer.slice(at, at + dataLen));
    at += dataLen;
  }
  return out;
}
