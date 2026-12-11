// Why the canvas has a clock of its own: https://github.com/milanofthe/sanity/issues/95

let virtual: number | null = null;
let aheadOfWall = 0;

export const clock = {
  now(): number {
    return virtual ?? performance.now() + aheadOfWall;
  },
};

export function holdClock(): void {
  virtual = clock.now();
}

export function advanceClock(ms: number): void {
  if (virtual !== null) virtual += ms;
}

export function releaseClock(): void {
  if (virtual === null) return;
  aheadOfWall = Math.max(0, virtual - performance.now());
  virtual = null;
}
