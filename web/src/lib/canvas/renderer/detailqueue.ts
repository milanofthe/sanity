export interface DetailRequest<K> {
  key: K;
  level: number;
  area: number;
}

export class DetailQueue<K> {
  private asked = new Map<K, DetailRequest<K>>();
  private heap: DetailRequest<K>[] = [];

  get size(): number {
    return this.asked.size;
  }

  ask(key: K, level: number, area: number): void {
    if (this.asked.get(key)?.level === level) return;
    const r = { key, level, area };
    this.asked.set(key, r);
    const h = this.heap;
    let i = h.length;
    h.push(r);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (h[p].area >= r.area) break;
      h[i] = h[p];
      i = p;
    }
    h[i] = r;
  }

  take(): DetailRequest<K> | undefined {
    while (this.heap.length > 0) {
      const r = this.pop();
      if (this.asked.get(r.key) !== r) continue;
      this.asked.delete(r.key);
      if (this.asked.size === 0) this.heap.length = 0;
      return r;
    }
    return undefined;
  }

  clear(): void {
    this.asked.clear();
    this.heap.length = 0;
  }

  private pop(): DetailRequest<K> {
    const h = this.heap;
    const top = h[0];
    const last = h.pop()!;
    const n = h.length;
    if (n === 0) return top;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      if (l >= n) break;
      const c = l + 1 < n && h[l + 1].area > h[l].area ? l + 1 : l;
      if (h[c].area <= last.area) break;
      h[i] = h[c];
      i = c;
    }
    h[i] = last;
    return top;
  }
}
