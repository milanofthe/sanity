import { base, launch, settled } from './browser.mjs';

const browser = await launch();
const page = await browser.newPage({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 2 });
page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
await page.goto(`${base}/?demo=pathsim`, { waitUntil: 'load' });
await page.waitForFunction(() => (document.querySelector('footer')?.textContent ?? '').includes('files'), null, { timeout: 60000 });
await settled(page);

const r = await page.evaluate(async () => {
  const app = window.__sanity.app;
  const s = app.scene;
  const m = s.media;
  const f = app.layout.files.filter((x) => x.media).sort((a, b) => b.w * b.h - a.w * a.h)[0];
  app.cam.stop();
  app.cam.x = f.x + f.w / 2;
  app.cam.y = f.y + f.h / 2;
  app.cam.zoom = Math.min(app.cam.vw / f.w, app.cam.vh / f.h);
  app.invalidate();
  for (let i = 0; i < 300 && (i < 30 || m.stats().loading > 0); i++) {
    app.invalidate();
    await new Promise((q) => requestAnimationFrame(q));
  }
  let drops = 0;
  const drop = m.drop.bind(m);
  m.drop = (p, slot) => {
    drops++;
    drop(p, slot);
  };
  const drawn = new Set();
  const render = s.render.bind(s);
  s.render = (cam, dt) => {
    render(cam, dt);
    drawn.add(s.imageDraws.length);
  };
  const t0 = performance.now();
  while (performance.now() - t0 < 3000) {
    app.invalidate();
    await new Promise((q) => requestAnimationFrame(q));
  }
  s.render = render;
  m.drop = drop;
  return { drops, drawn: [...drawn], held: m.stats().bytes, budget: typeof m.budget === 'function' ? m.budget() : m.budget };
});

console.log(`2560x1440 at dpr 2, widest picture fitted, 3 s at rest: ${r.drops} dropped, pictures drawn per frame ${r.drawn.join(', ')}, ${(r.held / 1e6).toFixed(0)} of ${(r.budget / 1e6).toFixed(0)} MB`);
await browser.close();
let failed = false;
if (r.drops > 0) {
  console.log(`FAIL pictures on screen were dropped while the view held still, so the picture budget does not follow the screen`);
  failed = true;
}
if (r.drawn.length !== 1 || r.drawn[0] === 0) {
  console.log(`FAIL the pictures drawn changed from frame to frame`);
  failed = true;
}
if (failed) process.exit(1);
console.log('pictures hold still on a large screen');
