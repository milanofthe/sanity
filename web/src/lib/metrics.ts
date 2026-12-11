/**
 * Geometry, in world units. One world unit is one CSS pixel at zoom 1, so at
 * zoom 1 a line of code is exactly `lineHeight` units tall.
 *
 * Every measurement here is a whole multiple of `charWidth` horizontally and
 * of `lineHeight` vertically, and that is load bearing rather than tidy.
 * The text is monospace, so the content already lives on a lattice; if the
 * chrome around it does not, the lattice is broken at every panel boundary.
 * The previous values had a 16 unit title bar over 4 units of padding, and
 * 20 mod 14 is 6, so the text lines of any two panels were six units out of
 * step and no two lines on the canvas ever shared a baseline. Horizontally a
 * 6 unit pad against a 7 unit character did the same thing.
 *
 * With everything on the lattice, a panel's inner width is a whole number of
 * characters and its inner height a whole number of lines, by construction.
 * The padding is one character on each side, the title bar of one line is the
 * vertical padding, two characters separate the text columns of a panel, and
 * a directory has one cell of frame and one line for its label.
 */
export const metrics = {
  lineHeight: 14,
  charWidth: 7,
  panelPadX: 7,
  panelPadY: 0,
  titleHeight: 14,
  columnGutter: 14,
  dirPad: 14,
  dirLabelHeight: 14,
  borderWidth: 1,
} as const;

/**
 * Resolution of a file's overview texture layer.
 *
 * `texCols` has to be at least `columns.max`, or the texture is sampling a
 * panel at less than one texel per character and the result is visibly soft.
 * At 64 it was: panels narrower than 64 characters came out sharp and wider
 * ones blurred, in the same view, which read as a rendering fault rather than
 * as a level of detail.
 *
 * Source lines are squeezed into `texRows` when the file is longer, which is
 * intended: at these zoom levels individual lines are not resolvable anyway.
 */
export const overview = {
  texCols: 128,
  texRows: 256,
} as const;

/**
 * Layout grid cell, in world units: one line height square.
 *
 * The treemap subdivides in whole cells, so every panel and directory edge in
 * the layout lands on this lattice. One line tall and two characters wide, so
 * it is the coarsest cell that the content's own lattice divides evenly.
 */
export const CELL = metrics.lineHeight;

/**
 * Column width bounds for a panel, in characters.
 *
 * `preferredMin` is what the layout aims for and what the fitting passes grow
 * a file's area to reach. `hardMin` is where a panel stops being worth
 * drawing, and it is far lower on purpose: treating the preference as a floor
 * made the fitting loop chase a handful of tiny files forever, when a 12
 * character column is cramped rather than broken.
 *
 * `max` is bounded by the overview texture's width, because a panel wider than
 * `texCols` is sampled at less than one texel per character and looks soft
 * next to its neighbours.
 *
 * `minLines` is the fewest lines a code column is quantized to.
 *
 * `maxPerPanel` is how many code columns a panel may wrap its lines into.
 *
 * Raised from twelve, which turned out to be the binding constraint on the
 * whole layout rather than a detail of one panel. Twelve columns is the
 * widest a panel can be, so it is also the flattest slot it can fill, and
 * for a very tall file that is barely wider than square: an 8045 line file
 * tops out at 1.04. The treemap hands out slots a little wider than square
 * as a matter of course, so those files could not fill their slots, the
 * fitting loop bought area to compensate, and 200 files of 4000 lines ended
 * up with a canvas 4.4 times larger than they needed. At 32 the bound stops
 * binding: the same case fills 99 percent with panels 1.00 times the area
 * they need, in two passes instead of forty.
 *
 * Nothing else moved. The column count a panel actually picks comes from
 * aiming at a square, so ordinary files never come near the cap, and the
 * other six repository shapes in the layout check are unchanged to the
 * decimal.
 *
 * `minPerColumn` is the fewest lines a column is worth splitting into.
 *
 * A panel wraps into newspaper columns to reach a shape the treemap can
 * place, and shape alone is happy to cut a short file into four columns of
 * twenty five: measured on pathsim, ten panels held fewer than forty lines
 * a column, among them a 36 line workflow file in two columns of 23.
 * Reading those means jumping back to the top for something that would have
 * fitted on one screen.
 *
 * It is a trade, and this is where to turn it. A crowded panel is offered
 * exactly the area that would keep it whole, so the higher this is, the
 * more of the canvas short files take and the fewer times a reader jumps.
 * Swept on pathsim, counting column breaks and wrapped rows per hundred
 * lines against the canvas area:
 *
 *   off   18.7 breaks,  570 canvas,  26 of 186 short files in one column
 *   40    17.9 breaks,  580 canvas,  45
 *   50    16.1 breaks,  610 canvas,  61
 *   60    14.0 breaks,  672 canvas,  98
 *   70    12.4 breaks,  753 canvas, 111
 *   100    6.8 breaks, 1128 canvas, 168
 *
 * Every value lays out cleanly in all nine shapes layout-check covers, no
 * misfits and no unusable panels, so the choice is only about how much
 * canvas fewer jumps are worth.
 *
 * Sixty: fewer jumps than the first version of this rule managed at fifty,
 * 14.0 against 15.0, for four percent more canvas than it took.
 *
 * `fullWidthShare` is the share of a file's lines a column should be wide
 * enough for, so that only the rest wrap; see `fullCols` in tree.ts. Zero turns
 * the preference off.
 *
 * Wrapped rows were most of what a reader jumps over, and nearly all of
 * them came from columns a fifth narrower than the file's usual line, not
 * from lines too long for any column: the treemap hands a file its area in
 * a shape that does not divide into whole columns of its width. A panel
 * whose columns come out narrower than this is offered the area for wider
 * ones, exactly that much, the way a crowded one is. Swept on pathsim,
 * column breaks and wrapped rows per hundred lines against the canvas:
 *
 *   off    11.9 breaks, 696 canvas
 *   0.9     4.6 breaks, 836 canvas
 *   0.95    3.6 breaks, 879 canvas
 *
 * Against the layout before any of this, 14.0 breaks at 679: at 0.95, 226
 * of pathsim's 328 text files have fewer breaks and 11 have more, by five
 * at most; at 0.9, 17 have more, and without the preference 71, by up to
 * 26, since the files that do not get width lose some of theirs to the ones
 * that do. The first version of this left the line-number margin out of the
 * width it asked for and gave half the gain.
 */
export const columns = {
  preferredMin: 24,
  hardMin: 12,
  max: Math.min(120, overview.texCols),
  maxPerPanel: 32,
  minLines: 4,
  minPerColumn: 60,
  fullWidthShare: 0.95,
} as const;

/**
 * Percentile of the non-blank line widths that a panel is sized for, the same
 * as `PANEL_WIDTH_PERCENTILE` in crates/sanity-core/src/constants.rs, which
 * sizes the panels of real files. The maximum is set by a single outlier: on
 * generated repositories the widest line ran three times the median, so two
 * thirds of a panel sized to it was blank.
 */
export const PANEL_WIDTH_PERCENTILE = 0.9;

/**
 * Bounds of the canvas proportion, width over height, which otherwise follows
 * the window, and the proportion without a window. Swept from 1.0 to 3.0 on a
 * 989 file repository, the fill stayed between 95.8 and 96.6 percent and the
 * mean panel aspect between 1.24 and 1.41, so the bounds only keep a very tall
 * or very wide window from stacking the project into a ribbon.
 */
export const ROOT_ASPECT = { min: 0.8, max: 3.2, fallback: 16 / 9 } as const;

/**
 * The fitting loop of the layout.
 *
 * `passes` caps the loop, which stops as soon as nothing misfits. The worst
 * case in scripts/layout-check.mjs, 800 files of twelve lines across 87
 * directories, settles on pass 32 in 8 ms, and a realistic repository takes
 * three to thirteen.
 *
 * `nudge` is the factor a misfitting panel gets on top of the area it asked
 * for, without which a panel whose need equals its area gets the same slot
 * back. A preference gets no nudge: with it, a panel that stayed crowded for
 * ten passes came out with 1.06^10 = 1.79 times its area, and the short files
 * of pathsim took 34 percent of the canvas for 24 percent of the lines.
 */
export const fitting = { passes: 40, nudge: 1.06 } as const;

/**
 * When a layout carried over from the one before is kept.
 *
 * `aspectSlack` is how much worse a shape a carried row may have than the row
 * a fresh layout lays in its place, and `aspectFine` a shape that a carried
 * row keeps whatever the fresh one is. Relative alone, the check laid rows of
 * 2.5 to 1 fresh because a fresh row came out at 1.6. Measured as stretch
 * against panels moved over 200 changes on pathsim, rapidfem and rslab, 1.5
 * and 3 held the 95th percentile stretch at 3.2, 4.2 and 8.5 against 17.9, 9.8
 * and 30.3 without the check, and moved as many panels per step as before,
 * 1.5, 0.8 and 5.5 percent.
 *
 * `aspectLoose` is the pair while a folder fills in, whose rows were cut for
 * estimates. Laying a row fresh then jumped a third of the canvas in a test
 * where every estimate was a fifth off. On sane, rapidmesh, fastsim and
 * pathsim the opening moved no more with the loose pair, and the first
 * relayout after it moved at most 0.4 percent of the canvas.
 *
 * `fillSlack`, `bloatSlack` and `stretchSlack` are how much less fill, more
 * bloat and more stretch at the 95th percentile the carried layout may have
 * than a fresh one before the fresh one is taken. The stretch is a net under
 * the row check, which keeps a carried layout within about twice the stretch
 * of a fresh one (rslab, 8.5 against 4.3 over 200 changes). Without either,
 * pathsim drifted to 18 against 2.8.
 *
 * `referenceDrift` is the share of files and of lines by which the project
 * may move from the one a fresh reference layout was taken of, and
 * `referenceUses` how many relayouts it serves, before a fresh layout is
 * computed again. A fresh layout costs six times a carried one, 485 ms against
 * 83 at 20,000 files.
 */
export const carry = {
  aspectSlack: 1.5,
  aspectFine: 3,
  aspectLoose: [3, 6],
  fillSlack: 0.02,
  bloatSlack: 1.15,
  stretchSlack: 3,
  referenceDrift: 0.02,
  referenceUses: 25,
} as const;

/**
 * Size of the panel of a picture.
 *
 * A picture asks for the width of `pixelShare` of its pixels at its
 * proportion, at most `maxCols` characters, one code column, and at most
 * `maxLines` lines tall. Sized by area alone, a 4000 by 2000 render came out
 * 2992 wide, six columns and larger than most source files of the project.
 * The width ceiling binds from about a megapixel up. Without the height
 * ceiling, a phone screenshot of one part wide to two parts tall came out 78
 * lines tall at 75 columns. `minLines` is the floor on its height.
 */
export const picture = { pixelShare: 1 / 3, maxCols: 75, minLines: 3, maxLines: 45 } as const;

/**
 * Animation timings, in seconds.
 *
 * `flash` is how long the panel flash lasts, and `markHold` and `markFade` how
 * long the line marks are held and then faded. All three are short, because
 * what they report is an event. This was one number, a ninety second decay,
 * and it was wrong in both directions at once: too long to read as something
 * happening, and long enough that the canvas never stopped redrawing while an
 * agent worked. See recency.ts. The marks were held for four seconds, with the
 * border lit alongside them for a while, and that read as a glow rather than
 * as a change: what a change should look like is the file flashing and its
 * lines flashing, red for what went and green for what came, and then
 * nothing. So a second and a half, of which the last second is the fade.
 *
 * `batchWave` is the time from the first file of a batch starting its change
 * to the last: a commit, a save of several files, a formatter's pass. They go
 * one after another, top left to bottom right, so the eye can follow them
 * round the canvas; all at once they were one flicker in several places, and
 * which files it had been was gone before it could be seen.
 *
 * `lodFade` is a level-of-detail crossfade, `reflow` a panel sliding and
 * scaling to its new place after a layout, and `appear` a panel settling in
 * when it first appears. `appearStagger` spreads the first panel to the last
 * by distance from the centre, so a project blooms outward rather than
 * arriving as one block: long enough to read as an arrival, short enough that
 * nobody waits for it. `appearScale` is the scale a panel starts at, close to
 * one, because a panel is a rectangle in a grid of rectangles and anything
 * more than a nudge reads as a bounce rather than as settling.
 *
 * `changeOut` is the fade of the lines that are going away before the new
 * content is put in, short because it is the first half of one gesture.
 * `changeIn` is the settle of the lines that arrived from the change colour
 * down to the standing band, longer than the removal, so that what is now
 * there is what the reader ends up looking at.
 */
export const timing = {
  flash: 0.5,
  markHold: 1.5,
  markFade: 1,
  batchWave: 0.25,
  lodFade: 0.18,
  reflow: 0.45,
  appear: 0.32,
  appearStagger: 0.45,
  changeOut: 0.28,
  changeIn: 0.5,
  appearScale: 0.93,
} as const;

/** The monospace font of the canvas, and the size its glyph atlas is rasterised at. */
export const font = {
  mono: '"SF Mono", ui-monospace, "JetBrains Mono", Menlo, monospace',
  atlasSize: 48,
} as const;

/**
 * Time a frame may spend on the main thread writing overviews: uploading what
 * the workers sent back, handing over the files of a project being opened, and
 * asking for detail for panels that just grew large enough on screen to need
 * it, in that order. Detail is asked for after the frame is drawn, so what is
 * on screen never waits for it; what it writes shows on a later frame.
 */
export const UPLOAD_BUDGET_MS = 6;

/**
 * Longest a backend call on the way of a save or a history step may take, in
 * milliseconds, before it counts as failed.
 *
 * Those calls are made one after another, so one that never answers holds up
 * every one after it. A command that panics in the backend never sends its
 * reply, and the window then waited on it for good, the status bar still
 * saying live while nothing changed on screen. The slowest real call is a
 * checkout re-reading thousands of files, which takes a few seconds.
 */
export const BACKEND_REPLY_TIMEOUT_MS = 60_000;

/**
 * Milliseconds between the last keystroke in the search field and the text
 * search. One search reads the whole repository, which takes 7 to 8 ms in the
 * backend on 18.6 MB over 1062 files, and a burst of typing should not queue
 * one of them per key.
 */
export const TEXT_SEARCH_DEBOUNCE_MS = 140;

/**
 * Smallest size an exact glyph atlas is built at, in device pixels of em.
 *
 * Four rather than the eight this started at, because text takes over from
 * the token bars at four pixels per line, where the em is about three pixels
 * at dpr 1. With a floor of eight, every em under 7.5 pixels was scaled from
 * an atlas too large for it: at 8 pixels per line on a dpr 1 screen, 18.9
 * percent of the edge pixels were mid-ramp against 18.0 drawn 1:1.
 */
export const EXACT_GLYPH_MIN_PX = 4;

/**
 * Texel rows per height class of the overview textures. A file lands in the
 * smallest class at least as tall as its screen rows, capped at the largest.
 *
 * The classes are powers of two one apart, not four: with a factor of four
 * between classes a 400 line file is given 1024 texel rows and wastes three
 * quarters of them, which measured as hundreds of megabytes across a real
 * repository. One texel row per source line is the right resolution because
 * token geometry does not take over until three pixels per line, and lines
 * have to stay distinguishable up to that point.
 */
export const HEIGHT_CLASSES = [32, 64, 128, 256, 512, 1024, 2048, 4096] as const;

/**
 * Overview rasterisations handed to a worker and not yet back, before the pool
 * counts as full and the frame loop stops handing over files for now.
 *
 * A file's arrays are a few kilobytes, so this is a few megabytes in flight.
 * Eight was too few: the frame loop hands over files between frames, and at
 * eight per worker the workers sat idle for most of every frame waiting for
 * the next batch.
 */
export const RASTER_JOBS_PER_WORKER = 128;

/**
 * Mip level of the overview that every file holds, 8 texels across, a 256th
 * of the full texture, which is all a panel a few pixels wide can show.
 *
 * Level 0 is the full texture, 128 texels across, and each level after it
 * halves both sides. Finer levels are held only for panels large enough on
 * screen to need them, under a budget, so the memory follows the screen
 * rather than the project: one full layer per file came to 204 KB per file,
 * 6.1 GB at 30,000 files, and at 100,000 files the context was lost and
 * nothing was drawn at all.
 */
export const BASE_LEVEL = 4;

/**
 * Storage budget of one overview array texture, from which its layer count
 * follows, so a class of tall files gets few layers per chunk and a class of
 * short ones many.
 *
 * The last chunk of every class is only partly filled. On a 989 file project,
 * 232 of 1221 layers were empty at 8 MB, 19 percent of 273 MB, and 119 of
 * 1108 at 4 MB, with 260 MB in total. At 1 MB the total was 244 MB, but the
 * frame at the zoom that shows the whole project took 1.50 ms instead of
 * 0.95, because a chunk is a draw call wherever something in it is visible.
 */
export const CHUNK_BUDGET_BYTES = 4 << 20;

/**
 * Sizes of the fixed glyph atlas levels, in device pixels of em, which text is
 * drawn from while the camera moves.
 *
 * Close together, because the gap between them is blur. A glyph is drawn from
 * the smallest level at least as large as it needs, so a level 2.2 times too
 * big is a glyph minified by 2.2. Measured at dpr 2 with three levels, 80
 * percent of the ink was half-tone at 6 pixels per line. Each step here is
 * about 1.4, so nothing is minified by more than that.
 */
export const FIXED_GLYPH_SIZES = [5, 7, 10, 14, 20, 28, 40, 56, 80, 112] as const;

/**
 * Horizontal positions within a pixel that an exact glyph atlas holds each
 * glyph at.
 *
 * A glyph at rest is drawn 1:1 from its cell, so it starts on a whole pixel,
 * and a character is rarely a whole number of pixels wide: at 13.3 pixels per
 * line on a dpr 1 screen it is 6.65, and snapping each glyph on its own made
 * the gaps between letters alternate between 6 and 7 pixels. Browsers solve
 * this the same way: the glyph is rasterised at a few fractional offsets, and
 * each one is drawn from the variant nearest to where it falls, so the spacing
 * is even to a quarter of a pixel.
 */
export const GLYPH_SUBPIXEL_PHASES = 4;

/**
 * Panels in view past which the canvas is drawn from tiles, and below which it
 * is drawn live again.
 *
 * Measured with the whole project in view, a live frame of 1,300 panels took
 * 0.9 ms, 10,000 took 5.3 ms and 30,000 took 16 ms. Below a few thousand the
 * live view is cheap and exactly current, and above it the tiles pay. Two
 * numbers, so that a view hovering around one of them does not switch on
 * every frame.
 */
export const FAR_ENTER = 4000;
export const FAR_LEAVE = 3000;

/**
 * Shortest time in milliseconds between two renders of the rest image for
 * changes inside it, as opposed to the view moving.
 *
 * While a large project loads, every frame adds panels to the rest image, and
 * rendering it again for each of them was a full live frame, 55 ms at 100,000
 * files, on every frame for four minutes.
 */
export const REST_MIN_MS = 250;

/**
 * Bytes per device pixel of the canvas that pictures may hold on the GPU,
 * above a floor of 64 MB, so that their budget follows the screen.
 *
 * At rest every picture on screen is made for exactly the pixels it covers,
 * so together they are at most one screen of them: four bytes each and a
 * third again for the mip chain, 5.4 per pixel. A picture fading in holds the
 * one it replaces until the fade is done, which doubles that for a moment, and
 * what was just panned past is worth keeping. A fixed 64 MB was less than one
 * screen of 5K: sixteen pictures in view came to 96 MB, the ones on screen
 * were evicted to make room for themselves, asked for again at once, and the
 * pictures flickered for as long as the view held still.
 */
export const MEDIA_BYTES_PER_PIXEL = 16;

/**
 * Main-thread milliseconds per frame that bringing pictures in may take,
 * charged with the uploads only, since the decoding runs off the main thread.
 *
 * Charging the decode was charging the budget for work the frame never did:
 * a hundred thumbnails, whose uploads cost 1.3 ms each, were paced as though
 * they cost six. On a folder of 118 pictures, from the canvas appearing to the
 * last thumbnail on screen, it took 725 ms at 8 and 528 ms at 16, with the same
 * frame times. Twelve of a sixteen millisecond frame is a floor under the rest
 * of the scene rather than a number the pictures needed. A fixed gap of 16 ms
 * between starts, from when a decode meant reading a multi-megabyte source,
 * made 118 thumbnails of 128 pixels take 2.5 s to appear, one per frame, while
 * the work itself was under a second.
 */
export const MEDIA_FRAME_BUDGET_MS = 12;

/**
 * Picture level, in pixels of width, up to which a request starts at once,
 * without waiting for the camera to hold still.
 *
 * The waiting is there so that a pan does not spend the frame decoding
 * sources it will have moved past. A thumbnail costs about a millisecond, it
 * is what every small panel is drawn from at any zoom, and the next camera
 * move does not throw it away. On a folder of 118 pictures with the wait,
 * nothing started until the opening camera flight had finished, and the
 * first thumbnail appeared at 700 ms.
 */
export const MEDIA_CHEAP_LEVEL = 128;

/**
 * Milliseconds the camera has to hold still before a picture drawn from far
 * too little is decoded, against 100 ms for any other picture.
 *
 * Two frames and not zero: without the wait, a zoom sweep pulled full-size
 * textures for every picture it passed through, 43 decodes and 58 MB held for
 * panels that were gone by the time they arrived.
 */
export const MEDIA_URGENT_QUIET_MS = 32;

/**
 * Pixels a picture may fall short of its rect in height and still be
 * resampled onto it rather than asked for again.
 *
 * A page is rendered at the width it is asked for and comes back at its own
 * height, which rounds a pixel to either side of the height of the rect, and
 * falling through to the largest size for that rendered pages at 4096 pixels,
 * 800 ms each, for one pixel.
 */
export const MEDIA_ROUNDING_PX = 2;

/**
 * Milliseconds the camera has to hold still before the view counts as at
 * rest, which draws text from the exact glyph atlas, pictures 1:1 and the far
 * view from its rest image.
 *
 * At rest only after a moment, not in the first frame without movement.
 * Input arrives at its own rate rather than once per frame, and whatever else
 * keeps the frame loop going, detail streaming in or a picture fading, draws
 * frames between two steps of a zoom. Each of those counted as rest, so every
 * other frame of a gesture drew the text from the exact atlas and the
 * pictures 1:1 and the next from the fixed ones: 159 switches in 160 frames
 * of a wheel zoom, which was visible as flicker.
 */
export const REST_QUIET_MS = 150;

/**
 * How much of a line box a token bar is worth as ink, which weighs the colour
 * of a bar between its token colour and the panel behind it.
 *
 * The 86 characters that code is made of, rasterised at the atlas size, put
 * ink on 15.2 percent of a character cell, which is 21.3 percent of a line
 * box. The overview texture that the bars take over from is rasterised with
 * its saturation weighting and comes out far stronger than the ink alone, so
 * at 0.21 the panel lost a third of its luminance the moment the bars
 * arrived. Measured across the hand-over as the spread in mean luminance:
 *
 *   0.21   18.8, the bars visibly weaker than both neighbours
 *   0.30   16.0
 *   0.42   12.3
 *   0.55    8.8
 *   0.68    6.7, the flattest, and still an average rather than the flat
 *          token colour that a bar was drawn in before
 */
export const BAR_INK = 0.68;

/**
 * Pixels per line over which the overview texture hands over to the token
 * bars, and the token bars to the text.
 *
 * The bands are wide, because a narrow band reads as a switch rather than a
 * transition. Token bars stay crisp down to about two pixels per line, so
 * giving them up at three threw away the sharpest thing on screen.
 *
 * Text starts at four pixels per line and is fully up at six. The band was
 * walked down from twelve to seventeen in three steps, each guess too cautious
 * in the same direction. The question is not when glyphs look good but when
 * they beat bars, and a soft word beats a sharp bar almost at once, since the
 * bar only stands in for the word. A wide band is also a long stretch where
 * neither picture is fully there, so the band is two pixels rather than five.
 * Four is the floor: below it the em box is under three and a half pixels, and
 * glyphs cannot be told from noise.
 *
 * Where a hand-over belongs is settled by moving the numbers while watching,
 * so `?lod=tokensFrom,tokensTo,textFrom,textTo` overrides them and the status
 * bar shows the values in effect.
 */
export const LOD_BANDS = { tokensFrom: 1.8, tokensTo: 3.2, textFrom: 4, textTo: 6 } as const;

/**
 * Height of a token bar as a share of the line before the text arrives.
 *
 * Measured as the mean luminance of the panel from 1.4 to 4.4 pixels per line,
 * which is the whole hand-over from the overview texture:
 *
 *   0.68   58.7 down to 49.5, a spread of 9.2, and it stays low: the bars are
 *          visibly thinner than the texture they replace
 *   1.00   58.3 to 61.4, a spread of 9.4, overshooting the other way once the
 *          texture is gone
 *   0.78   58.7 to 51.9, a spread of 6.8, the flattest of the three
 *
 * A flat line cannot be reached: a bar covers the width of its token exactly,
 * the texture spreads it over 128 texels per panel, and the two never carry
 * the same ink. What is minimised is how much the picture changes while the
 * zoom is turned.
 */
export const SPAN_BAR_FILL = 0.78;
