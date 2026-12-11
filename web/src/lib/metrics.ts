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
