// Colour arithmetic for the renderer, as pure functions.
//
// Here rather than inline because it is the kind of thing that looks right and
// is not. `mixToward` sets the target to the base's own luminance before
// mixing, which is exactly what a directory tint wants, a hue at the
// background's brightness. Used for a changed-line band it produces a band
// with no contrast at all: the sanity theme's added colour is near white, and
// matching it to a charcoal panel turned it into charcoal. The band was being
// drawn, in the right place, and was invisible.

/** Unpack 0xRRGGBB into normalised channels. */
export const rgb = (hex: number): [number, number, number] => [
  ((hex >> 16) & 0xff) / 255,
  ((hex >> 8) & 0xff) / 255,
  (hex & 0xff) / 255,
];

/** Pack normalised channels back, clamped. */
export const pack = (r: number, g: number, b: number): number => {
  const q = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
  return (q(r) << 16) | (q(g) << 8) | q(b);
};

/** Relative luminance, Rec. 709 weights, on the raw channels. */
export const luminance = (hex: number): number => {
  const [r, g, b] = rgb(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/**
 * A plain channel-wise blend, `t` of the way from `from` to `to`.
 *
 * Deliberately not `mixToward`, which matches the target's luminance to the
 * base first. That is what a directory tint wants and the opposite of what
 * fading something out wants: fading has to reach the background, luminance
 * and all, or it never disappears.
 */
export function lerp(from: number, to: number, t: number): number {
  if (t <= 0) return from;
  if (t >= 1) return to;
  const [fr, fg, fb] = rgb(from);
  const [tr, tg, tb] = rgb(to);
  return pack(fr + (tr - fr) * t, fg + (tg - fg) * t, fb + (tb - fb) * t);
}

/**
 * The same colour at a different luminance, keeping its hue.
 *
 * Two directions, because neither one works on its own. Scaling the channels
 * down darkens correctly but cannot brighten past white; lifting towards white
 * brightens correctly but desaturates. So darkening scales and brightening
 * lifts, which is what keeps a hue recognisable at both ends.
 */
export function atLuminance(hex: number, want: number): number {
  const [r, g, b] = rgb(hex);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const target = Math.max(0, Math.min(1, want));
  if (lum <= 0) return pack(target, target, target);
  if (target <= lum) {
    const k = target / lum;
    return pack(r * k, g * k, b * k);
  }
  // Lift towards white by the fraction of the remaining headroom needed.
  const k = Math.min(1, (target - lum) / Math.max(1e-6, 1 - lum));
  return pack(r + (1 - r) * k, g + (1 - g) * k, b + (1 - b) * k);
}

/**
 * A colour used at the base's own luminance, then mixed in.
 *
 * For tints that must not change how light something is: a directory frame
 * takes a hue from the palette without becoming brighter or darker than the
 * background it sits on.
 */
export function mixToward(base: number, target: number, amount: number): number {
  if (amount <= 0) return base;
  const lum = luminance(base);
  if (luminance(target) <= 0) return base;
  const matched = rgb(atLuminance(target, lum));
  const [br, bg, bb] = rgb(base);
  return pack(
    br * (1 - amount) + matched[0] * amount,
    bg * (1 - amount) + matched[1] * amount,
    bb * (1 - amount) + matched[2] * amount,
  );
}

/**
 * Bounds on how far a band's brightness may sit from the panel's, as a
 * fraction of `strength`.
 *
 * Both ends are needed and both were found the hard way. Without the floor, a
 * change colour close to the panel's own brightness produces a band nobody can
 * see: the sanity theme's added colour is near white, and a plain mix towards
 * it barely moved a charcoal panel. Without the ceiling, a saturated one
 * blows out: `--deleted` is pure red, and setting its luminance without
 * bounding it gave a band of fluorescent red with unreadable code on top.
 */
const MIN_STEP = 0.12;
const MAX_STEP = 0.35;

/**
 * A background band for a changed line.
 *
 * Two things at once, and neither works alone. The panel is mixed towards the
 * change colour, which is what carries the hue and, just as importantly,
 * desaturates it: a band of pure red behind code is overwhelming at any
 * brightness, because luminance and saturation are different things. Then the
 * result's brightness is pushed to a bounded distance from the panel's, which
 * is what keeps a low-contrast palette visible and a high-contrast one
 * readable.
 *
 * The step goes away from whatever the panel is, so a light theme needs no
 * second rule.
 */
export function bandColour(panel: number, change: number, strength: number): number {
  if (strength <= 0) return panel;
  const mixed = lerp(panel, change, strength);

  const lp = luminance(panel);
  const away = lp < 0.5 ? 1 : -1;
  const natural = Math.abs(luminance(mixed) - lp);
  const step = Math.min(MAX_STEP * strength, Math.max(MIN_STEP * strength, natural));
  return atLuminance(mixed, lp + away * step);
}

const WASH_PER_DEPTH = 0.04;
const WASH_DEPTH_CYCLE = 3;

export interface DirPalette {
  data: number[];
  dirTint: number;
  dirWash: number;
  surface: { dirBg: number; borderStrong: number; ink: number; chrome: number };
}

/**
 * A directory's wash and frame colour.
 *
 * One of the theme's own hues, so a frame is a colour the scheme actually
 * contains, and none for the trunk, which gets the border colour instead.
 * Tint strength is a theme token: a monochrome palette sets it to zero and
 * gets depth from the wash alone, which is what it wants.
 */
export function dirColours(
  pal: DirPalette, hue: number, depth: number,
): { tint: number; edge: number; coloured: boolean } {
  const colour = hue >= 0 ? pal.data[hue] : pal.surface.borderStrong;
  const wash = pal.dirWash + WASH_PER_DEPTH * (depth % WASH_DEPTH_CYCLE);
  return {
    tint: mixToward(pal.surface.dirBg, colour, wash),
    edge: hue >= 0 ? mixToward(pal.surface.borderStrong, colour, pal.dirTint) : colour,
    coloured: hue >= 0 && pal.dirTint > 0,
  };
}

// https://www.w3.org/TR/WCAG21/#dfn-relative-luminance and #contrast-minimum
const WCAG_AA_TEXT_CONTRAST = 4.5;
const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

export function contrast(a: number, b: number): number {
  const [la, lb] = [a, b].map((hex) => {
    const [r, g, bl] = rgb(hex).map(linear);
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  });
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const HALF_CHANNEL_STEP = 0.5 / 255;

export function dirNameColour(pal: DirPalette, hue: number): number | null {
  if (!dirColours(pal, hue, 0).coloured) return null;
  const colour = pal.data[hue];
  const readable = (c: number) => contrast(c, pal.surface.chrome) >= WCAG_AA_TEXT_CONTRAST;
  if (readable(colour)) return colour;
  let far = luminance(colour);
  let near = luminance(pal.surface.ink);
  while (Math.abs(near - far) > HALF_CHANNEL_STEP) {
    const mid = (far + near) / 2;
    if (readable(atLuminance(colour, mid))) near = mid;
    else far = mid;
  }
  return atLuminance(colour, near);
}
