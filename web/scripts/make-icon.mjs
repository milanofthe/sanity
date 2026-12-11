import { writeFileSync } from 'node:fs';
import { wordmark, wordmarkBody } from './logo.mjs';

const WORDMARK_STROKE = 58;
const ICON_STROKE = 74;
const ICON_GAP = 30;

const CHARCOAL = '#16181a';
const LOGO_RED = '#ff0000';

// The macOS icon grid: https://developer.apple.com/design/human-interface-guidelines/app-icons
const ICON_CANVAS = 1024;
const APPLE_ICON_BODY = 824;
const APPLE_ICON_RADIUS = 185;
const APPLE_ICON_INSET = (ICON_CANVAS - APPLE_ICON_BODY) / 2;

const r = (v) => Math.round(v * 1000) / 1000;

function icon({ body, radius, share }) {
  const m = wordmark(ICON_STROKE, { letters: false, gap: ICON_GAP });
  const k = (body.w * share) / Math.max(m.width, m.height);
  const x = body.x + (body.w - m.width * k) / 2;
  const y = body.y + (body.h - m.height * k) / 2;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ICON_CANVAS} ${ICON_CANVAS}" width="${ICON_CANVAS}" height="${ICON_CANVAS}">`,
    '<title>sanity</title>',
    `<rect x="${body.x}" y="${body.y}" width="${body.w}" height="${body.h}" rx="${radius}" fill="${CHARCOAL}"/>`,
    wordmarkBody(m, LOGO_RED, 'sanity-cut', `translate(${r(x)} ${r(y)}) scale(${r(k)})`),
    '</svg>',
    '',
  ].join('\n');
}

const appleBody = { x: APPLE_ICON_INSET, y: APPLE_ICON_INSET, w: APPLE_ICON_BODY, h: APPLE_ICON_BODY };
writeFileSync('assets/sanity-icon.svg', icon({ body: appleBody, radius: APPLE_ICON_RADIUS, share: 0.62 }));
writeFileSync('web/public/favicon.svg', icon({ body: { x: 0, y: 0, w: ICON_CANVAS, h: ICON_CANVAS }, radius: 150, share: 0.8 }));

const w = wordmark(WORDMARK_STROKE);
writeFileSync(
  'assets/sanity-logo.svg',
  [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w.width} ${w.height}" width="${w.width}" height="${w.height}">`,
    '<title>sanity</title>',
    wordmarkBody(w, LOGO_RED),
    '</svg>',
    '',
  ].join('\n'),
);

writeFileSync(
  'web/src/lib/ui/SanityMark.svelte',
  `<script lang="ts">
	let { height = 16 }: { height?: number } = $props();
</script>

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w.width} ${w.height}" height={height} width={(height * ${w.width}) / ${w.height}} role="img" aria-label="sanity">
${wordmarkBody(w, 'currentColor', 'sanity-mark-cut')}
</svg>

<style>
	svg {
		display: block;
		flex: none;
		color: var(--accent);
	}
</style>
`,
);

console.log(`logo, icon, favicon and SanityMark written, at a stroke of ${WORDMARK_STROKE}`);
