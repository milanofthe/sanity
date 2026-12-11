import { openApp, settled } from './browser.mjs';

const SHIFT_LIMIT = 0.05;
const EDGE_PX = 40;

const { browser, page } = await openApp({ width: 1000, height: 700, source: 'demo=pathsim' });

let failed = false;
const fail = (msg) => {
  console.log(`FAIL ${msg}`);
  failed = true;
};

for (const ppl of [9, 2.5]) {
  await page.evaluate((ppl) => window.__sanity.zoomTo(ppl / 14), ppl);
  await settled(page);
  await page.evaluate(() => {
    const s = window.__sanity.app.scene;
    window.__frames = [];
    if (!s.__logged) {
      const render = s.render.bind(s);
      s.render = (cam, dt) => {
        render(cam, dt);
        window.__frames?.push({ t: performance.now(), still: s.cameraStill });
      };
      s.__logged = true;
    }
  });
  await page.evaluate(() => {
    window.__busy = true;
    const drawBetweenWheelStepsAsStreamingDoes = () => {
      if (!window.__busy) return;
      window.__sanity.app.invalidate();
      requestAnimationFrame(drawBetweenWheelStepsAsStreamingDoes);
    };
    requestAnimationFrame(drawBetweenWheelStepsAsStreamingDoes);
  });
  await page.mouse.move(500, 350);
  for (let i = 0; i < 60; i++) {
    await page.mouse.wheel(0, i % 3 === 0 ? -6 : -4);
    await page.waitForTimeout(8 + (i * 7) % 17);
  }
  const stopped = await page.evaluate(() => {
    window.__busy = false;
    return performance.now();
  });
  await page.waitForTimeout(600);
  const r = await page.evaluate((stopped) => {
    const f = window.__frames;
    window.__frames = null;
    const during = f.filter((x) => x.t <= stopped);
    const after = f.filter((x) => x.t > stopped);
    return {
      frames: during.length,
      still: during.filter((x) => x.still).length,
      rest: after.filter((x) => x.still).length,
      parked: !window.__sanity.app.running,
    };
  }, stopped);
  console.log(`rest: wheel zoom at ${ppl} px/line: ${r.frames} frames, ${r.still} of them at rest, ${r.rest} at rest after, parked ${r.parked}`);
  if (r.still > 0) fail(`${r.still} frames of a zoom at ${ppl} px/line were drawn as if at rest between two wheel steps`);
  if (r.rest < 1) fail(`the view at ${ppl} px/line was never drawn at rest after the zoom stopped, so its text stays soft`);
  if (!r.parked) fail(`the loop kept running after the zoom at ${ppl} px/line came to rest`);
}

for (const ppl of [0.6, 1.5, 2.5, 4.5, 6, 9]) {
  const r = await page.evaluate(async ([ppl, edge]) => {
    const app = window.__sanity.app;
    const s = app.scene;
    const gl = s.gl;
    const cam = app.cam;
    window.__sanity.zoomTo(ppl / 14);
    for (let i = 0; i < 90; i++) await new Promise((q) => requestAnimationFrame(q));
    cam.x = Math.round(cam.x * cam.zoom) / cam.zoom;
    cam.y = (Math.round(cam.y * cam.zoom) + 0.5) / cam.zoom;
    app.invalidate();
    for (let i = 0; i < 20; i++) await new Promise((q) => requestAnimationFrame(q));
    const W = gl.drawingBufferWidth;
    const H = gl.drawingBufferHeight;
    const frames = [];
    const render = s.render.bind(s);
    s.render = (c, dt) => {
      render(c, dt);
      const px = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
      frames.push({ px, x: c.x, y: c.y, z: c.zoom, still: s.cameraStill });
    };
    for (let i = 0; i < 30; i++) {
      cam.panBy(3, 2);
      app.invalidate();
      await new Promise((q) => setTimeout(q, 9 + (i * 7) % 15));
    }
    await new Promise((q) => setTimeout(q, 300));
    s.render = render;
    let worst = 0;
    for (let k = 1; k < frames.length; k++) {
      const a = frames[k - 1];
      const b = frames[k];
      if (b.still) continue;
      const dx = Math.round((a.x - b.x) * b.z);
      const dy = Math.round((a.y - b.y) * b.z);
      let n = 0;
      let off = 0;
      for (let y = edge; y < H - edge; y += 2) {
        for (let x = edge; x < W - edge; x += 2) {
          const ib = (y * W + x) * 4;
          const ia = ((y + dy) * W + x - dx) * 4;
          const d = Math.abs(a.px[ia] - b.px[ib]) + Math.abs(a.px[ia + 1] - b.px[ib + 1])
            + Math.abs(a.px[ia + 2] - b.px[ib + 2]);
          n++;
          if (d > 60) off++;
        }
      }
      worst = Math.max(worst, (100 * off) / n);
    }
    return { frames: frames.length, worst };
  }, [ppl, EDGE_PX]);
  console.log(`rounding: drag by whole pixels from a camera on a half pixel at ${ppl} px/line: ${r.frames} frames, worst ${r.worst.toFixed(2)}% off the shifted frame before`);
  if (r.frames < 10) fail(`a drag at ${ppl} px/line drew only ${r.frames} frames`);
  if (r.worst > SHIFT_LIMIT) fail(`a drag at ${ppl} px/line changed ${r.worst.toFixed(2)}% of the picture in one frame (at most ${SHIFT_LIMIT}%), so something on a half pixel hops`);
}

await browser.close();
if (failed) process.exit(1);
console.log('a wheel zoom draws nothing at rest until it stops and then parks, and a drag shifts every frame exactly');
