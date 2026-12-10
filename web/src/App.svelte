<script lang="ts">
	// The shell: toolbar, canvas, status bar. Holds the wiring between the
	// chrome's state and the canvas, and nothing else.
	import Toolbar from './Toolbar.svelte';
	import ContextMenu from '$lib/ui/ContextMenu.svelte';
	import MenuItem from '$lib/ui/MenuItem.svelte';
	import MenuSection from '$lib/ui/MenuSection.svelte';
	import Canvas from './Canvas.svelte';
	import StatusBar from './StatusBar.svelte';
	import ExportVideo from './ExportVideo.svelte';
	import FileTree from './FileTree.svelte';
	import type { CanvasApp, CanvasStats, LaidOutTree } from '$lib/canvas/app';
	import { folderName } from '$lib/filetree';
	import { project } from '$lib/state/project.svelte';
	import { ui } from '$lib/state/ui.svelte';
	import { history } from '$lib/state/history.svelte';
	import { openSynthetic, syntheticQuery } from '$lib/sources/synthetic';
	import {
		fixtureLoaded, fixtureName, loadFixture, openFixture,
	} from '$lib/sources/fixture';
	import {
		demoName, loadDemoIndex, rememberDemo, type DemoRepo,
	} from '$lib/sources/demo';
	import {
		fillRepo, historyGo, inTauri, loadHistory, loadRepo, loadedRoot, openInEditor, openLoaded, pickFolder,
		resyncWatch, showInFolder, startup, stopWatching, watchRepo,
	} from '$lib/sources/tauri';
	import type { UnlistenFn } from '@tauri-apps/api/event';
	import { bandsFromQuery, setBands } from '$lib/canvas/lod';
	import { IMAGE_HEIGHT, IMAGE_WIDTH, saveImage } from '$lib/image';

	let app = $state<CanvasApp | undefined>();
	let stats = $state<CanvasStats | null>(null);
	let tree = $state.raw<LaidOutTree | null>(null);
	let busy = $state(false);
	let error = $state<string | null>(null);
	let ctx = $state<{ x: number; y: number; path: string | null } | null>(null);
	/** The video export's dialog, open or not. */
	let videoOpen = $state(false);
	/** The repositories this build has a dump of, empty in the desktop app. */
	let demos = $state<DemoRepo[]>([]);
	/** One line about something that just happened, such as where an image was
	 *  written. Errors have their own slot; this is for the good news. */
	let notice = $state<string | null>(null);
	let noticeTimer = 0;

	/** Say something in the status bar. `hold` of 0 leaves it until replaced,
	 *  which is what a job still running needs. */
	function say(message: string | null, hold = 6000) {
		notice = message;
		clearTimeout(noticeTimer);
		if (message && hold > 0) {
			noticeTimer = setTimeout(() => (notice = null), hold) as unknown as number;
		}
	}

	/**
	 * Write the canvas to a PNG.
	 *
	 * Takes a second or two at 4K, most of it in the PNG encoder, and the
	 * canvas is unusable while it runs because the export borrows its drawing
	 * buffer. So it says what it is doing first and what came of it after.
	 */
	async function save(region: 'view' | 'project') {
		if (!app) return;
		say(`rendering up to ${IMAGE_WIDTH} x ${IMAGE_HEIGHT}…`, 0);
		try {
			const to = await saveImage(app, region);
			say(to ? `wrote ${to}` : 'not saved');
		} catch (e) {
			say(null);
			error = e instanceof Error ? e.message : String(e);
		}
	}
	/** The running watch, so opening another folder replaces it. */
	let unwatch: UnlistenFn | null = null;

	const fileName = (p: string) => p.split('/').pop() ?? p;

	/** Hand a file to something outside the app: the editor or the file
	 *  manager. Only a folder on disk has files to hand over. */
	function handOver(path: string, to: (path: string) => Promise<unknown>) {
		if (!inTauri() || !loadedRoot()) return;
		to(path).catch((e) => {
			error = e instanceof Error ? e.message : String(e);
		});
	}
	const openFile = (path: string) => handOver(path, openInEditor);

	// Re-open the scene whenever the set of drawn types changes. The layout is
	// a pure function of the file list, so this is the whole implementation of
	// the view picker: change what is in the list and lay it out again.
	let modeKey = $derived(
		`${project.groups.map((g) => `${g.id}:${g.mode}`).join(',')}|${project.viewRoot}`
	);

	/**
	 * Lay the scene out again.
	 *
	 * Keeps the camera by default. Fitting belongs to opening a project, not to
	 * rebuilding a scene: a watcher-driven relayout used to fly the view back
	 * to the whole project on every save, which made the live updates unusable
	 * for the thing they are for.
	 */
	function rebuild(keepView = true) {
		if (!app) return;
		if (fixtureLoaded()) openFixture(app, keepView);
		else if (loadedRoot()) openLoaded(app, keepView);
		else openSynthetic(app, false, keepView);
		if (project.viewRoot && tree?.root.children.length === 0) {
			setRoot('');
			return;
		}
		// A rebuild replaces the scene, and with it what it knows about the
		// query. Without this, a save while searching left the field filled and
		// the canvas unfiltered.
		if (query) onSearch(query);
	}

	function setRoot(dir: string) {
		project.setViewRoot(dir);
		lastModeKey = modeKey;
		rebuild();
		app?.fit();
	}

	// Only when the picker's own key actually changed. The groups array is
	// rebuilt whenever the watcher adds a file, and reacting to that reference
	// rather than to its content meant a save cost a second full layout.
	let lastModeKey = '';
	$effect(() => {
		if (!app || !modeKey) return;
		if (modeKey === lastModeKey) return;
		lastModeKey = modeKey;
		rebuild();
	});

	// Documents expanded or not changes their panels' shape, so the layout.
	let lastExpand = ui.expandDocuments;
	$effect(() => {
		const on = ui.expandDocuments;
		if (!app || on === lastExpand) return;
		lastExpand = on;
		rebuild();
	});

	/**
	 * Switch the files git ignores in or out.
	 *
	 * A rescan, because the backend only reads what it was asked to list. The
	 * view is kept: the panels that were there stay where they are and the
	 * ignored ones appear around them.
	 */
	async function setIgnored(on: boolean) {
		project.setIncludeIgnored(on);
		const root = loadedRoot();
		if (!app || busy || !root) return;
		busy = true;
		try {
			await loadRepo(root);
			rebuild(true);
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		} finally {
			busy = false;
		}
		// The watch goes on across the rescan: the backend starts it again once
		// every file is read.
		if (app) void fillRepo(app).catch((e) => (error = e instanceof Error ? e.message : String(e)));
	}

	async function openFolder(path?: string) {
		if (!app || busy) return;
		if (!inTauri()) {
			// In a plain browser tab there is no folder to open, so the Project
			// menu draws a fresh synthetic repo instead of doing nothing.
			openSynthetic(app, true);
			return;
		}
		const target = path ?? (await pickFolder());
		if (!target) return;
		busy = true;
		error = null;
		try {
			// Stop the previous watch before the scan, or events for the folder
			// being replaced would arrive against the new file list.
			unwatch?.();
			unwatch = null;
			await stopWatching();

			// The folder's switches as it was left, before the scan, which
			// they decide part of. Taken as given rather than as a change, so
			// the folder being replaced is not laid out again for them.
			project.recall(target);
			lastExpand = ui.expandDocuments;

			// First the layout, from estimates, then the contents as they are
			// read: the project is on screen at once and fills in, rather than
			// appearing after all of it has been read. See `fillRepo`.
			await loadRepo(target);
			await loadHistory();
			// A fresh project is fitted; everything after this keeps the view.
			lastModeKey = modeKey;
			rebuild(false);
			app.fit();
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
			busy = false;
			return;
		}
		busy = false;
		const canvas = app;
		try {
			if (!(await fillRepo(canvas))) return;
			// Watching is what makes this a monitor rather than a snapshot, so
			// it starts as soon as the folder is in. A folder that cannot be
			// watched is still viewable, which is why this does not fail the
			// open.
			unwatch = await watchRepo(canvas).catch((e) => {
				console.warn('watch failed', e);
				return null;
			});
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
	}

	/**
	 * Show one of the baked-in repositories.
	 *
	 * The same path a fixture takes, which is the point: the demo is not a
	 * second renderer with its own quirks, it is this app with a folder that
	 * arrives over HTTP. The root is set to the repository's own name, since
	 * the path the dump was made from belongs to the build machine.
	 */
	async function openDemo(id: string) {
		if (!app || busy) return;
		busy = true;
		error = null;
		try {
			await loadFixture(`demo/${id}`, { root: id, demo: true });
			lastModeKey = modeKey;
			rebuild(false);
			app.fit();
			rememberDemo(id);
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		} finally {
			busy = false;
		}
	}

	$effect(() => () => {
		unwatch?.();
		unwatch = null;
		void stopWatching();
	});

	// The canvas resolves its colours from CSS, so a theme switch has to tell
	// it to read them again.
	$effect(() => {
		// Reading the theme is what subscribes this effect to it.
		ui.theme;
		app?.refreshTheme();
	});
	$effect(() => {
		const a = app;
		ui.repaint = a ? () => a.repaintTheme() : null;
	});

	// The language tint, which the renderer keeps across a reopen.
	$effect(() => {
		app?.setLanguageTint(ui.tintLanguages);
	});

	// Directory names over the canvas, likewise.
	$effect(() => {
		app?.setDirLabels(ui.dirLabels);
	});

	// The history ticker's state on the handle scripts use, next to the app:
	// scripts/readme-shots.mjs shows the ticker in the web build, which has no
	// backend to fill it, and a module imported from the page is not always
	// the instance the app holds.
	$effect(() => {
		const handle = (window as unknown as { __sanity?: Record<string, unknown> }).__sanity;
		if (app && handle) handle.history = history;
	});

	/** Set while the GPU has taken the WebGL context away; see `watchContext`. */
	let contextLost = $state(false);


	let started = false;
	$effect(() => {
		if (!app || started) return;
		started = true;
		// A folder from the command line wins; otherwise show generated data so
		// the window has something to be before one is chosen.
		const fixture = fixtureName();
		if (fixture) {
			busy = true;
			loadFixture(fixture)
				.then(() => {
					rebuild(false);
					app?.fit();
				})
				.catch((e) => (error = e instanceof Error ? e.message : String(e)))
				.finally(() => (busy = false));
			return;
		}
		// A query that asks for a generated repository of a given shape wins
		// over everything: that is how the layout check drives its cases.
		if (syntheticQuery()) {
			openSynthetic(app, true);
			return;
		}
		// In a browser there is no folder to open, so the demo build shows one
		// of its repositories: the one that was linked to, or the first.
		if (!inTauri()) {
			void loadDemoIndex().then((list) => {
				demos = list;
				if (list.length > 0) return openDemo(demoName() ?? list[0].id);
				if (app) openSynthetic(app, true);
			});
			return;
		}
		startup().then((s) => {
			// SANITY_LOD uses the same form as ?lod=, so one parser serves both.
			const bands = s.lod ? bandsFromQuery(`?lod=${s.lod}`) : null;
			if (bands) setBands(bands);
			if (s.repo) openFolder(s.repo);
			else if (app && project.groups.length === 0) openSynthetic(app, true);
		});
	});

	// Search state lives here because the toolbar has the field and the canvas
	// has the panels: one of them has to own it, and this is where both are.
	let hover = $state<string | null>(null);
	let query = $state('');
	let matches = $state(0);
	let hitShown = $state(0);
	let hitTotal = $state(0);
	let hitFiles = $state(0);
	let at = $state(0);
	let toolbar: ReturnType<typeof Toolbar> | null = $state(null);
	let findTimer = 0;

	// Names and then text hits, in one list and one counter: the field says how
	// many places the query names, and Enter walks them in that order.
	const stepCount = $derived(matches + hitShown);
	const shownCount = $derived(matches + hitTotal);
	const searchNote = $derived(
		[
			matches > 0 ? `${matches} ${matches === 1 ? 'file' : 'files'} by name` : '',
			hitTotal > 0 ? `${hitTotal} in the text of ${hitFiles} ${hitFiles === 1 ? 'file' : 'files'}` : '',
			hitTotal > hitShown ? `first ${hitShown} of them steppable` : ''
		]
			.filter(Boolean)
			.join(', ')
	);

	/** Debounce before the text search, in ms. A keystroke reads the whole
	 *  repository, which is 7 to 8 ms in the backend, but a burst of typing
	 *  should not queue eight of them. */
	const FIND_DELAY = 140;

	function onSearch(q: string) {
		query = q;
		matches = app?.search(q).length ?? 0;
		// Back to the first match on every keystroke: the ranking changed, so a
		// position in the old list means nothing in the new one.
		at = 0;
		hitShown = 0;
		hitTotal = 0;
		hitFiles = 0;
		clearTimeout(findTimer);
		if (!q) return;
		findTimer = setTimeout(() => {
			void app?.findText(q).then((r) => {
				if (!r || r.stale || q !== query) return;
				hitShown = r.shown;
				hitTotal = r.total;
				hitFiles = r.files;
			});
		}, FIND_DELAY) as unknown as number;
	}

	/** Step through the hits, flying to each. */
	function step(by: number) {
		if (!app || stepCount === 0) return;
		const next = at === 0 && by > 0 ? 1 : at + by;
		const wrapped = ((next - 1 + stepCount) % stepCount) + 1;
		at = wrapped;
		app.focusMatch(wrapped - 1);
	}

	function onKeyDown(e: KeyboardEvent) {
		if (e.target instanceof HTMLInputElement) return;
		// The dialog has the keyboard, and while a video renders the canvas
		// and the ticker are its.
		if (videoOpen) return;
		// Slash and the platform's find key both land in the query field, which
		// is where every other tool on this machine puts them.
		if (e.key === '/' || ((e.metaKey || e.ctrlKey) && e.key === 'f')) {
			e.preventDefault();
			toolbar?.focusSearch();
			return;
		}
		if ((e.metaKey || e.ctrlKey) && e.key === 'b') {
			e.preventDefault();
			ui.setSidebar(!ui.sidebar);
			return;
		}
		// With a modifier held these belong to the system: Cmd and an arrow
		// is the start or end of a line, Alt and an arrow a word.
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		if (e.key === 'f' || e.key === ' ') {
			// Space on a focused button would press it again: the toolbar
			// button last clicked keeps the focus, and fitting is what space
			// is for here.
			e.preventDefault();
			app?.fit();
		}
		// Older and newer through the history, as the ticker's arrows do, and
		// in the same places: older on the left.
		const older = e.key === '[' || e.key === 'ArrowLeft';
		const newer = e.key === ']' || e.key === 'ArrowRight';
		if (app && history.commits.length > 0 && (older || newer)) {
			e.preventDefault();
			historyGo(app, history.target + (older ? 1 : -1));
		}
		if (e.key === 'Escape') {
			ui.openMenu = null;
			if (query) onSearch('');
		}
	}
</script>

<svelte:window onkeydown={onKeyDown} />

<Toolbar
	bind:this={toolbar}
	onopen={() => openFolder()}
	onreload={(path) => openFolder(path)}
	ondemo={(id) => openDemo(id)}
	onignored={(on) => setIgnored(on)}
	{demos}
	onsearch={onSearch}
	onnext={() => step(1)}
	onprev={() => step(-1)}
	{query}
	matches={shownCount}
	note={searchNote}
	{at}
	{busy}
	onhistory={(i) => app && historyGo(app, i)}
/>
<div class="body">
	<FileTree
		{tree}
		root={project.viewRoot}
		name={folderName(project.root) || 'project'}
		expanded={ui.sidebar}
		width={ui.sidebarWidth}
		theme={ui.theme}
		onresize={(w) => {
			if (w !== null) ui.setSidebarWidth(w);
			ui.setSidebar(w !== null);
		}}
		onfly={(path, folder) => (folder ? app?.focusDir(path) : app?.focusFile(path))}
		onroot={setRoot}
		onfit={() => app?.fit()}
	/>
	<Canvas
		bind:app
		onstats={(s) => (stats = s)}
		oncontext={(lost) => (contextLost = lost)}
		onhover={(path) => (hover = path)}
		onopenfile={openFile}
		oncontextmenu={(at) => (ctx = at)}
		onlayout={(t) => (tree = t)}
	/>
</div>
<StatusBar {stats} {hover} {error} {notice} {contextLost} onresync={() => void resyncWatch()} />

<ContextMenu x={ctx?.x ?? 0} y={ctx?.y ?? 0} open={ctx !== null} onclose={() => (ctx = null)}>
	{#if ctx?.path}
		<MenuSection title={fileName(ctx.path)} verbatim>
			<MenuItem
				label="Fit to view"
				icon="fit"
				onclick={() => {
					if (ctx?.path) app?.focusFile(ctx.path);
					ctx = null;
				}}
			/>
			<MenuItem
				label="Open in editor"
				icon="external"
				disabled={!inTauri() || !loadedRoot()}
				onclick={() => {
					if (ctx?.path) openFile(ctx.path);
					ctx = null;
				}}
			/>
			<MenuItem
				label="Show in folder"
				icon="folder"
				disabled={!inTauri() || !loadedRoot()}
				onclick={() => {
					if (ctx?.path) handOver(ctx.path, showInFolder);
					ctx = null;
				}}
			/>
			<MenuItem
				label="Copy path"
				icon="copy"
				onclick={() => {
					if (ctx?.path) navigator.clipboard?.writeText(ctx.path);
					ctx = null;
				}}
			/>
		</MenuSection>
	{/if}
	<MenuSection>
		<MenuItem
			label="Fit project"
			icon="fit"
			hint="f"
			onclick={() => {
				app?.fit();
				ctx = null;
			}}
		/>
	</MenuSection>
	{#if history.commits.length > 1}
		<MenuSection title="Video">
			<MenuItem
				label="Export history"
				icon="video"
				hint="MP4"
				onclick={() => {
					ctx = null;
					videoOpen = true;
				}}
			/>
		</MenuSection>
	{/if}
	<MenuSection title="Image">
		<MenuItem
			label="Save this view"
			icon="image"
			hint="4K"
			onclick={() => {
				ctx = null;
				void save('view');
			}}
		/>
		<MenuItem
			label="Save whole project"
			icon="image"
			hint="4K"
			onclick={() => {
				ctx = null;
				void save('project');
			}}
		/>
	</MenuSection>
</ContextMenu>

<ExportVideo
	open={videoOpen}
	{app}
	onclose={() => (videoOpen = false)}
	ondone={(to) => say(`wrote ${to}`)}
/>

<style>
	.body {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr);
		min-height: 0;
	}
</style>
