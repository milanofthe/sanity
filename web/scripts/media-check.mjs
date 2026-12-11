import { canvasBox, frameOnScreen, ink, launch, openDemo, settled } from './browser.mjs';

const FETCH_AND_DECODE_MS = 2500;
const MIN_INK_OF_A_PICTURE = 0.03;
const MIN_COLOURS_OF_A_PICTURE = 20;
const SHAPE_LOG2_TOLERANCE = 0.15;
const MIN_SHARE_IN_SHAPE = 0.8;
const A4_ASPECT = 595 / 842;
const BUDGET_MB = 64;
const BUDGET_SLACK = 1.02;
const MAX_FRAMES_AT_REST = 2;

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
const repo = process.env.SANITY_DEMO ?? 'rslab';
await openDemo(page, repo);
await settled(page);

let failures = 0;
const fail = (msg) => {
  console.log(`FAIL  ${msg}`);
  failures++;
};

const pictures = await page.evaluate(
  () => [...window.__sanity.app.scene.files.values()].filter((f) => f.node.media).length,
);
if (pictures === 0) {
  console.log('this repository has no pictures in it, nothing to check');
  await browser.close();
  process.exit(0);
}

const frameLargest = async (kind) => {
  const at = await page.evaluate((kind) => {
    const app = window.__sanity.app;
    const f = [...app.scene.files.values()]
      .filter((x) => (kind === 'document' ? x.node.media?.kind === 'document' : x.node.media && x.node.media.w > 800))
      .sort((a, b) => b.node.w * b.node.h - a.node.w * a.node.h)[0];
    app.cam.fit(f.node.x, f.node.y, f.node.x + f.node.w, f.node.y + f.node.h, 0.02);
    app.invalidate();
    const [sx, sy] = app.cam.worldToScreen(f.node.x, f.node.y);
    const [ex, ey] = app.cam.worldToScreen(f.node.x + f.node.w, f.node.y + f.node.h);
    return {
      path: f.node.path,
      media: f.node.media,
      x: Math.round(sx), y: Math.round(sy), w: Math.round(ex - sx), h: Math.round(ey - sy),
    };
  }, kind);
  await page.waitForTimeout(FETCH_AND_DECODE_MS);
  await settled(page);
  await frameOnScreen(page);
  const box = await canvasBox(page);
  const drawn = await ink(page, {
    x: box.x + at.x + 4,
    y: box.y + at.y + 18,
    width: Math.max(8, at.w - 8),
    height: Math.max(8, at.h - 24),
  });
  return { ...at, ...drawn };
};

const shot = await frameLargest('picture');
const held = await page.evaluate(() => window.__sanity.app.scene.media.stats());
console.log(
  `${pictures} pictures · ${shot.path.split('/').pop()} at ${shot.media.w}x${shot.media.h} in a ` +
    `${shot.w}x${shot.h} panel: ${(shot.ink * 100).toFixed(1)}% of it drawn, ` +
    `${shot.colours} colours · cache ${held.count} images, ${(held.bytes / 1048576).toFixed(1)} MB`,
);
if (shot.ink < MIN_INK_OF_A_PICTURE) fail(`the picture is not visible: ${(shot.ink * 100).toFixed(1)}% of the panel is drawn`);
if (shot.colours < MIN_COLOURS_OF_A_PICTURE) fail(`only ${shot.colours} colours in the panel, so it is not an image`);
if (held.count === 0) fail('nothing in the picture cache after it was drawn');

const shapes = await page.evaluate((a4) =>
  [...window.__sanity.app.scene.files.values()]
    .filter((f) => f.node.media && f.node.w > 0 && f.node.h > 0)
    .map((f) => ({
      path: f.node.path,
      want:
        f.node.media.w > 0 && f.node.media.h > 0
          ? f.node.media.w / f.node.media.h
          : a4,
      got: f.node.w / f.node.h,
    })),
  A4_ASPECT,
);
const off = shapes
  .map((p) => ({ ...p, err: Math.abs(Math.log2(p.got / p.want)) }))
  .sort((a, b) => b.err - a.err);
const worst = off[0];
const within = off.filter((p) => p.err < SHAPE_LOG2_TOLERANCE).length;
console.log(
  `panel shape: ${within} of ${shapes.length} within ${((2 ** SHAPE_LOG2_TOLERANCE - 1) * 100).toFixed(0)} percent of their picture; ` +
    `worst ${worst.path.split('/').pop()} wants ${worst.want.toFixed(2)}, got ${worst.got.toFixed(2)}`,
);
if (within < shapes.length * MIN_SHARE_IN_SHAPE) {
  fail(`only ${within} of ${shapes.length} panels have their picture's proportion`);
}

const levels = await page.evaluate(async () => {
  const app = window.__sanity.app;
  const mediaOf = () => app.scene.media.stats().bytes;
  const close = mediaOf();
  app.fit();
  app.invalidate();
  await new Promise((r) => setTimeout(r, 1200));
  return { close, far: mediaOf() };
});
console.log(
  `held ${(levels.close / 1048576).toFixed(1)} MB with one picture large, ` +
    `${(levels.far / 1048576).toFixed(1)} MB fitted to the project`,
);

const budget = await page.evaluate(async () => {
  const app = window.__sanity.app;
  const pics = [...app.scene.files.values()].filter((f) => f.node.media);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const f of pics) {
    x0 = Math.min(x0, f.node.x); y0 = Math.min(y0, f.node.y);
    x1 = Math.max(x1, f.node.x + f.node.w); y1 = Math.max(y1, f.node.y + f.node.h);
  }
  app.cam.fit(x0, y0, x1, y1, 0.01);
  app.invalidate();
  await new Promise((r) => setTimeout(r, 3500));
  return { ...app.scene.media.stats(), pxPerLine: app.stats.pxPerLine };
});
console.log(
  `every picture on screen at once: ${budget.count} held, ` +
    `${(budget.bytes / 1048576).toFixed(1)} MB of texture`,
);
if (budget.bytes > BUDGET_MB * BUDGET_SLACK * 1048576) {
  fail(`the cache holds ${(budget.bytes / 1048576).toFixed(1)} MB, past its ${BUDGET_MB} MB budget`);
}
if (budget.count === 0) fail('nothing held with every picture on screen');

const docs = await page.evaluate(() =>
  [...window.__sanity.app.scene.files.values()].filter(
    (f) => f.node.media?.kind === 'document',
  ).length,
);
if (docs === 0) {
  console.log('no documents in this repository, so the rendered page is not checked here');
} else {
  const doc = await frameLargest('document');
  console.log(
    `${docs} documents · ${doc.path.split('/').pop()} (${doc.media.pages} page) in a ` +
      `${doc.w}x${doc.h} panel: ${(doc.ink * 100).toFixed(1)}% drawn, ${doc.colours} colours`,
  );
  if (doc.ink < MIN_INK_OF_A_PICTURE || doc.colours < MIN_COLOURS_OF_A_PICTURE) {
    fail(`the document's first page is not on its panel: ${(doc.ink * 100).toFixed(1)}% drawn, ${doc.colours} colours`);
  }
}

await settled(page);
const idle = await page.evaluate(async () => {
  const app = window.__sanity.app;
  const before = app.drawn;
  await new Promise((r) => setTimeout(r, 700));
  return app.drawn - before;
});
if (idle > MAX_FRAMES_AT_REST) fail(`${idle} frames drawn while nothing was happening`);
else console.log('ok    the canvas goes quiet again once the pictures are in');

await browser.close();
console.log(failures === 0 ? '\nthe pictures are drawn, sized by zoom, inside the budget' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
