import { luminance, rgb } from './colour.ts';

// An enum cannot be stripped from the types: https://nodejs.org/api/typescript.html#type-stripping
export const Family = {
  Systems: 0,
  Scripting: 1,
  Web: 2,
  Data: 3,
  Prose: 4,
  Hardware: 5,
} as const;

export type Family = (typeof Family)[keyof typeof Family];

export const LANGUAGE_IDS = {
  rust: 1, python: 2, typescript: 3, tsx: 4, javascript: 5, c: 6, cpp: 7, go: 8, json: 9, toml: 10,
  yaml: 11, markdown: 12, css: 13, html: 14, latex: 15, bash: 16, markdown_inline: 17, veriloga: 18,
  spice: 19, php: 20, xml: 21, dtd: 22, java: 23, kotlin: 24,
} as const;

const L = LANGUAGE_IDS;

const FAMILY: Record<number, Family> = {
  [L.rust]: Family.Systems,
  [L.python]: Family.Scripting,
  [L.typescript]: Family.Web,
  [L.tsx]: Family.Web,
  [L.javascript]: Family.Web,
  [L.c]: Family.Systems,
  [L.cpp]: Family.Systems,
  [L.go]: Family.Systems,
  [L.json]: Family.Data,
  [L.toml]: Family.Data,
  [L.yaml]: Family.Data,
  [L.markdown]: Family.Prose,
  [L.css]: Family.Web,
  [L.html]: Family.Web,
  [L.latex]: Family.Prose,
  [L.bash]: Family.Scripting,
  [L.markdown_inline]: Family.Prose,
  [L.veriloga]: Family.Hardware,
  [L.spice]: Family.Hardware,
  [L.php]: Family.Web,
  [L.xml]: Family.Data,
  [L.dtd]: Family.Data,
  [L.java]: Family.Systems,
  [L.kotlin]: Family.Systems,
};

export const FAMILY_COUNT = 7;

export function familyOf(langId: number): number {
  const f = FAMILY[langId];
  return f === undefined ? FAMILY_COUNT - 1 : f;
}

// Why the families, and why the unclaimed colour is the dimmest: https://github.com/milanofthe/sanity/issues/95
export function familyColours(data: number[], dim: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < FAMILY_COUNT - 1; i++) out.push(data[i % data.length]);
  out.push(dim);
  return out;
}

export function familyTints(colours: number[]): Float32Array<ArrayBuffer> {
  const out = new Float32Array(colours.length * 3);
  colours.forEach((c, i) => {
    const [r, g, b] = rgb(c);
    const k = 1 / Math.max(1e-4, luminance(c));
    out[i * 3] = r * k;
    out[i * 3 + 1] = g * k;
    out[i * 3 + 2] = b * k;
  });
  return out;
}
