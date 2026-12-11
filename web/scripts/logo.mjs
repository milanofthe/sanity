export const ORIGINAL_STROKE = 48;

const r2 = (v) => Math.round(v * 100) / 100;

export function rounded(points, corners = []) {
  let d = `M${r2(points[0][0])} ${r2(points[0][1])}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [ax, ay] = points[i - 1];
    const [bx, by] = points[i];
    const [cx, cy] = points[i + 1];
    const l1 = Math.hypot(bx - ax, by - ay);
    const l2 = Math.hypot(cx - bx, cy - by);
    const u = [(bx - ax) / l1, (by - ay) / l1];
    const v = [(cx - bx) / l2, (cy - by) / l2];
    const turn = Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1])));
    let r = corners[i - 1] ?? 0;
    if (r <= 0 || turn < 1e-6) {
      d += `L${r2(bx)} ${r2(by)}`;
      continue;
    }
    const t = Math.min(r * Math.tan(turn / 2), l1 / 2, l2 / 2);
    r = t / Math.tan(turn / 2);
    const sweep = u[0] * v[1] - u[1] * v[0] > 0 ? 1 : 0;
    d += `L${r2(bx - u[0] * t)} ${r2(by - u[1] * t)}`;
    d += `A${r2(r)} ${r2(r)} 0 0 ${sweep} ${r2(bx + v[0] * t)} ${r2(by + v[1] * t)}`;
  }
  const [ex, ey] = points[points.length - 1];
  return `${d}L${r2(ex)} ${r2(ey)}`;
}

export function wordmark(t = ORIGINAL_STROKE, { letters = true, gap = 36 } = {}) {
  const c = t / 2;
  const grow = t - ORIGINAL_STROKE;
  const xTop = t + 37;
  const xHeight = 274;
  const base = xTop + xHeight;
  const height = base + 60 + t;
  const railTop = c;
  const railBottom = height - c;

  const strokes = [];
  const clipped = [];
  let x = 0;

  const sW = 192 + grow;
  const sLeft = 12 + c;
  const sRight = sW - c;
  const sBar = base;
  const sTopTurn = xTop + 50;
  const sBottomTurn = sBar - 121;
  x = sW;

  if (!letters) x += gap;

  if (letters) x = 252 + grow * 1.5;
  const aW = 163 + grow * 1.5;
  const aL = x + c;
  const aR = x + aW - c;
  const aTerm = xTop + 77;
  const aBowl = xTop + 112 + c;
  const aArch = 78 + grow / 2;
  const bowlH = base - c - aBowl;
  if (letters) {
    strokes.push(rounded([[aL + 5, aTerm], [aL + 5, xTop + c], [aR, xTop + c], [aR, base]], [aArch, aArch]));
    strokes.push(rounded(
      [[aR, aBowl], [aL, aBowl], [aL, base - c], [aR, base - c]],
      [bowlH / 2, bowlH / 2],
    ));
    x += aW;
  }

  if (letters) x = 471 + grow * 3.5;
  const nW = 164 + grow * 1.5;
  const nL = x + c;
  const nR = x + nW - c;
  const nArch = 72 + grow / 2;
  if (letters) {
    strokes.push(rounded([[nL, xTop], [nL, base]]));
    strokes.push(rounded([[nL, xTop + c + nArch + 10], [nL, xTop + c], [nR, xTop + c], [nR, base]], [nArch, nArch]));
    x += nW;

    x = 702 + grow * 5.5;
    strokes.push(rounded([[x + c, xTop], [x + c, base]]));
    x += t;

    x = 821 + grow * 7;
    const tStem = x + c;
    strokes.push(rounded([[tStem, 0], [tStem, base]]));
    x += t;

    x = 928 + grow * 8.5;
  }

  const yW = 183 + grow * 1.2;
  const slope = 72 / 299;
  const across = c * Math.hypot(1, slope);
  const yR = x + yW - across;
  const yL = x + across;
  const above = t;
  const start = (at, dir) => [at + dir * slope * above, xTop - above];
  const yCorner = [yR - slope * (railBottom - xTop), railBottom];
  const joinY = xTop + 250 + grow;
  const joinX = yR - slope * (joinY - xTop);
  clipped.push(rounded([start(yR, 1), yCorner, [0, railBottom]], [70]));
  clipped.push(rounded([start(yL, -1), [joinX, joinY]]));
  x += yW;

  const width = x;
  strokes.unshift(rounded(
    [[width, railTop], [sLeft, railTop], [sLeft, sTopTurn], [sRight, sBottomTurn], [sRight, sBar], [0, sBar]],
    [70, 28, 28, 70],
  ));
  return { width: r2(width), height: r2(height), stroke: t, xTop, strokes, clipped };
}

export function wordmarkBody(w, color, id = 'sanity-cut', transform = '') {
  const lines = [
    `<clipPath id="${id}"><rect x="0" y="${w.xTop}" width="${w.width}" height="${w.height - w.xTop}"/></clipPath>`,
    `<g${transform ? ` transform="${transform}"` : ''} fill="none" stroke="${color}" stroke-width="${w.stroke}" stroke-linecap="butt" stroke-linejoin="miter">`,
    ...w.strokes.map((d) => `  <path d="${d}"/>`),
    `  <g clip-path="url(#${id})">`,
    ...w.clipped.map((d) => `    <path d="${d}"/>`),
    '  </g>',
    '</g>',
  ];
  return lines.join('\n');
}
