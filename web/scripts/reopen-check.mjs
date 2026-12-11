import { base, launch, settled } from './browser.mjs';

const OPENS = 6;
const SOURCES = ['demo=pathsim', 'files=6000&seed=7'];

function countResources() {
  const live = new Map();
  const bytes = new WeakMap();
  const bound = new Map();
  let unit = 0;
  window.__opened = 0;
  const kinds = {
    Texture: 'textures', Buffer: 'buffers', Program: 'programs', Framebuffer: 'framebuffers',
    VertexArray: 'vertexArrays', Renderbuffer: 'renderbuffers', Shader: 'shaders',
  };
  const proto = WebGL2RenderingContext.prototype;
  for (const [type, kind] of Object.entries(kinds)) {
    live.set(kind, new Map());
    const create = proto[`create${type}`];
    const del = proto[`delete${type}`];
    proto[`create${type}`] = function (...a) {
      const o = create.apply(this, a);
      if (o) live.get(kind).set(o, window.__opened);
      return o;
    };
    proto[`delete${type}`] = function (o) {
      live.get(kind).delete(o);
      return del.call(this, o);
    };
  }
  const activeTexture = proto.activeTexture;
  proto.activeTexture = function (u) {
    unit = u;
    return activeTexture.call(this, u);
  };
  const bindTexture = proto.bindTexture;
  proto.bindTexture = function (target, tex) {
    bound.set(`${unit}:${target}`, tex);
    return bindTexture.call(this, target, tex);
  };
  const sized = (target, b) => {
    const tex = bound.get(`${unit}:${target}`);
    if (tex) bytes.set(tex, b);
  };
  const mips = (levels, w, h) => {
    let sum = 0;
    for (let l = 0; l < levels; l++) sum += Math.max(1, w >> l) * Math.max(1, h >> l);
    return sum;
  };
  const texStorage2D = proto.texStorage2D;
  proto.texStorage2D = function (target, levels, fmt, w, h) {
    sized(target, 4 * mips(levels, w, h));
    return texStorage2D.call(this, target, levels, fmt, w, h);
  };
  const texStorage3D = proto.texStorage3D;
  proto.texStorage3D = function (target, levels, fmt, w, h, d) {
    sized(target, 4 * mips(levels, w, h) * d);
    return texStorage3D.call(this, target, levels, fmt, w, h, d);
  };
  const texImage2D = proto.texImage2D;
  proto.texImage2D = function (target, level, ...a) {
    if (level === 0) {
      const src = a.length === 4 ? a[3] : null;
      const w = src ? src.width ?? src.displayWidth : a[1];
      const h = src ? src.height ?? src.displayHeight : a[2];
      sized(target, 4 * w * h);
    }
    return texImage2D.call(this, target, level, ...a);
  };
  const workers = new Map();
  live.set('workers', workers);
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(...a) {
      super(...a);
      workers.set(this, window.__opened);
    }

    terminate() {
      workers.delete(this);
      super.terminate();
    }
  };
  window.__resources = () => {
    const total = { textureMb: 0 };
    const replaced = {};
    for (const [kind, objects] of live) {
      total[kind] = objects.size;
      replaced[kind] = 0;
      for (const opened of objects.values()) {
        if (opened > 0 && opened < window.__opened) replaced[kind]++;
      }
    }
    for (const t of live.get('textures').keys()) total.textureMb += (bytes.get(t) ?? 0) / 2 ** 20;
    total.textureMb = Math.round(total.textureMb * 10) / 10;
    return { total, replaced };
  };
}

const line = (r) => Object.entries(r).map(([k, v]) => `${k} ${v}`).join(', ');
let failures = 0;

for (const source of SOURCES) {
  const browser = await launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.log(`[error] ${e.message}`));
  const glErrors = [];
  page.on('console', (m) => {
    if (/WebGL|GL_INVALID/.test(m.text())) glErrors.push(m.text());
  });
  await page.addInitScript(countResources);
  await page.goto(`${base}/?${source}`, { waitUntil: 'load' });
  await page.waitForFunction(() => (document.querySelector('footer')?.textContent ?? '').includes('files'), null, { timeout: 180000 });
  await settled(page, 180000);

  let last = null;
  for (let i = 1; i <= OPENS; i++) {
    await page.evaluate(() => {
      window.__opened++;
      window.__sanity.relayout();
    });
    await page.waitForTimeout(500);
    await settled(page, 180000);
    last = await page.evaluate(() => ({
      ...window.__resources(), vramMb: window.__sanity.app.stats.vramMb, waiting: window.__sanity.app.pending.length,
    }));
    console.log(`${source}, open ${i}: ${line(last.total)}, vramMb ${last.vramMb}, files waiting ${last.waiting}`);
    if (last.waiting > 0) {
      console.log(`FAIL  ${source}: open ${i} stopped with ${last.waiting} files not handed over`);
      failures++;
    }
  }
  await browser.close();

  if (glErrors.length > 0) {
    console.log(`FAIL  ${source}: ${glErrors.length} WebGL errors, the first: ${glErrors[0]}`);
    failures++;
  } else {
    console.log(`ok    ${source}: no WebGL errors`);
  }
  const kept = Object.entries(last.replaced).filter(([, n]) => n > 0);
  if (kept.length > 0) {
    console.log(`FAIL  ${source}: the ${OPENS - 1} replaced scenes still hold ${line(Object.fromEntries(kept))}`);
    failures++;
  } else {
    console.log(`ok    ${source}: the ${OPENS - 1} replaced scenes hold nothing`);
  }
}

console.log(failures === 0
  ? '\nopening a project again gives back everything the scene before it held'
  : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
