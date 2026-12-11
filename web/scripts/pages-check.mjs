// Expanded documents: every page of a PDF, as an option; see `pageGrid` and
// `pushPages`.
//
//   layout    a document of many pages is a grid of them near a screen's
//             proportion, and each page in it is as large as the one page
//             the collapsed document shows.
//   asking    zoomed out, no page is asked for below `PAGE_MIN_PX`; with the
//             document filling the view, each page once and small; with a
//             page filling half the view, that page at the pixels it covers;
//             zoomed into one page, only the pages in view, at the size they
//             are shown, and the texture held inside the budget.
//
// Against the demo's own pages, which the dump renders with the renderer the
// app uses; see examples/dump.rs.
import { base, canvasBox, launch, settled } from './browser.mjs';

let failures = 0;
const report = (ok, text) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${text}`);
  if (!ok) failures++;
};

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
await page.goto(`${base}/?demo=nanospice`, { waitUntil: 'load' });
await page.waitForFunction(() => (document.querySelector('footer')?.textContent ?? '').includes('files'), null, { timeout: 60000 });
await settled(page);

const DOC = 'talk/slides.pdf';

await page.evaluate(async () => {
  const { pageSheet, showsAllPages } = await import('/src/lib/canvas/layout/tree.ts');
  const { mediaArea } = await import('/src/lib/canvas/renderer/scene.ts');
  window.__pageRect = (n, zoom, p) => {
    const { left, top, availW, availH } = mediaArea(n, zoom);
    const pw = n.media.w;
    const ph = n.media.h;
    const sheet = showsAllPages(n.media) ? pageSheet(n.media.pages, pw, ph) : { cols: 1, gap: 0, w: pw, h: ph };
    const k = Math.min(availW / sheet.w, availH / sheet.h);
    const x0 = left + (availW - sheet.w * k) / 2;
    const y0 = top + (availH - sheet.h * k) / 2;
    return {
      x: x0 + (p % sheet.cols) * (pw + sheet.gap) * k,
      y: y0 + Math.floor(p / sheet.cols) * (ph + sheet.gap) * k,
      w: pw * k,
      h: ph * k,
    };
  };
});

const collapsed = await page.evaluate((DOC) => {
  const app = window.__sanity.app;
  const n = app.layout.files.find((f) => f.path === DOC);
  return { w: n.w, h: n.h, page: window.__pageRect(n, app.cam.maxZoom, 0).w };
}, DOC);

const layout = await page.evaluate(async (DOC) => {
  const app = window.__sanity.app;
  const src = app.lastSource;
  await app.relayout({
    ...src,
    entries: src.entries.map((e) => (e.media?.kind === 'document' ? { ...e, media: { ...e.media, expanded: true } } : e)),
  });
  // Every page asked for, recorded on its way through, and handed back at the
  // width it was asked for, the way `pdf_page` renders one in the app: the
  // demo carries each page at a single width. Read with the app's own parser:
  // the key's format is the app's to change, and when it did, this saw no
  // pages asked for at all.
  const { parseMediaKey } = await import('/src/lib/canvas/mediakey.ts');
  window.__asks = [];
  const media = app.scene.media;
  const fetch = media.fetchBytes;
  const atWidth = async (bytes, width) => {
    const bitmap = await createImageBitmap(new Blob([bytes]));
    const canvas = new OffscreenCanvas(width, Math.round((width * bitmap.height) / bitmap.width));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return (await canvas.convertToBlob()).arrayBuffer();
  };
  media.fetchBytes = async (key, level) => {
    const { page } = parseMediaKey(key);
    const bytes = await fetch(key, level);
    if (page === undefined || !bytes) return bytes;
    window.__asks.push({ page, level });
    return atWidth(bytes, level);
  };
  const n = app.layout.files.find((f) => f.path === DOC);
  return { pages: n.media.pages, w: n.w, h: n.h, page: window.__pageRect(n, app.cam.maxZoom, 0).w };
}, DOC);
const panelAspect = layout.w / layout.h;
report(
  layout.pages === 26 && panelAspect > 1 && panelAspect < 2.4,
  `${layout.pages} slides laid out as a grid, the panel ${panelAspect.toFixed(2)} wide for 1 tall`,
);
report(
  layout.page >= collapsed.page * 0.8,
  `a slide is ${layout.page.toFixed(0)} wide expanded and ${collapsed.page.toFixed(0)} collapsed, ` +
    `the panel ${((layout.w * layout.h) / (collapsed.w * collapsed.h)).toFixed(1)} times the area`,
);

const asksAt = async (fit) => {
  await page.evaluate(async ({ DOC, fit }) => {
    const app = window.__sanity.app;
    window.__asks.length = 0;
    const n = app.layout.files.find((f) => f.path === DOC);
    if (fit === 'all') app.fit(0);
    else if (fit === 'doc') app.cam.fit(n.x, n.y, n.x + n.w, n.y + n.h, 0.02);
    else {
      // The first slide where `pushPages` puts it, filling the view, or with
      // as much again above and below it, so it fills half of the view.
      const r = window.__pageRect(n, app.cam.zoom, 0);
      const pad = fit === 'half' ? r.h / 2 : 0;
      app.cam.fit(r.x, r.y - pad, r.x + r.w, r.y + r.h + pad, fit === 'half' ? 0 : 0.02);
    }
    for (const frames of [30, 30]) {
      for (let i = 0; i < frames; i++) {
        app.invalidate();
        await new Promise((r) => requestAnimationFrame(r));
      }
      await app.scene.media.settled();
    }
    const [vx0, vy0, vx1, vy1] = app.scene.viewRect;
    window.__visible = [];
    for (let p = 0; p < n.media.pages; p++) {
      const r = window.__pageRect(n, app.cam.zoom, p);
      if (r.x < vx1 && r.x + r.w > vx0 && r.y < vy1 && r.y + r.h > vy0) window.__visible.push(p);
    }
    const first = window.__pageRect(n, app.cam.zoom, 0);
    window.__first = {
      share: (first.h * app.cam.zoom) / app.cam.vh,
      device: first.w * app.cam.zoom * app.cam.dpr,
      points: n.media.w,
      css: first.w * app.cam.zoom,
    };
  }, { DOC, fit });
  await settled(page);
  const r = await page.evaluate(() => ({
    asks: window.__asks.slice(),
    visible: window.__visible,
    first: window.__first,
    held: window.__sanity.app.scene.media.stats().bytes,
    budget: window.__sanity.app.scene.media.budget(),
    cpuMs: window.__sanity.app.stats.cpuMs,
  }));
  return Object.assign(r.asks, r);
};

const PAGE_MIN_PX = await page.evaluate(async () => (await import('/src/lib/canvas/renderer/scene.ts')).PAGE_MIN_PX);
const levelAt = await page.evaluate(async () => {
  const { levelAt } = await import('/src/lib/canvas/renderer/mediatex.ts');
  return Object.fromEntries(Array.from({ length: 4096 }, (_, w) => [w, levelAt(w)]));
});

const whole = await asksAt('all');
report(
  whole.length === 0 || whole.first.css >= PAGE_MIN_PX,
  `the whole project in view: ${whole.length} pages asked for, a slide ${whole.first.css.toFixed(0)} px wide`,
);

const doc = await asksAt('doc');
const docPages = new Set(doc.map((a) => a.page));
const docMax = Math.max(0, ...doc.map((a) => a.level));
report(
  docPages.size === 26 && docMax <= levelAt[Math.ceil(doc.first.device)],
  `the document filling the view: ${docPages.size} pages asked for, the largest at ${docMax} px ` +
    `for slides ${doc.first.device.toFixed(0)} px wide`,
);

const half = await asksAt('half');
const halfFirst = Math.max(0, ...half.filter((a) => a.page === 0).map((a) => a.level));
report(
  half.first.share > 0.45 && Math.abs(halfFirst / half.first.device - 1) < 0.05,
  `a slide filling ${(half.first.share * 100).toFixed(0)} percent of the view's height: asked at ${halfFirst} px ` +
    `for ${half.first.device.toFixed(0)} device px on screen, ${(halfFirst / half.first.points).toFixed(2)} px per point`,
);

const one = await asksAt('one');
const onePages = new Set(one.map((a) => a.page));
const oneMax = Math.max(0, ...one.map((a) => a.level));
const onScreen = new Set(one.visible);
report(
  onePages.size > 0 && onePages.size < 26 && [...onePages].every((p) => onScreen.has(p)),
  `zoomed into one page: ${onePages.size} pages asked for, all of them among the ${onScreen.size} on screen`,
);
report(
  oneMax > 0 && oneMax <= Math.ceil(one.first.device),
  `and the one in view at no more than it is shown: ${oneMax} px for ${one.first.device.toFixed(0)} on screen`,
);
const mb = (b) => (b / 1048576).toFixed(1);
report(
  one.held <= one.budget,
  `pictures hold ${mb(one.held)} MB against a budget of ${mb(one.budget)} MB, ${one.cpuMs.toFixed(2)} ms cpu a frame`,
);

// A picture of it, for looking at.
await asksAt('doc');
const box = await canvasBox(page);
await page.screenshot({ path: '/tmp/pages-check.png', clip: { x: box.x, y: box.y, width: box.w, height: box.h } });

await browser.close();
console.log(failures === 0 ? '\ndocuments expand, and ask only for the pages in view' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
