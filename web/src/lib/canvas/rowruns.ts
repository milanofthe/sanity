export const NO_RUN = -1;

export function rowRuns(keys: Int32Array, n: number, out: number[]): number[] {
  out.length = 0;
  let from = 0;
  let key = NO_RUN;
  for (let i = 0; i <= n; i++) {
    const k = i < n ? keys[i] : NO_RUN;
    if (k === key) continue;
    if (key !== NO_RUN) out.push(from, i, key);
    key = k;
    from = i;
  }
  return out;
}
