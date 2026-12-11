<script lang="ts">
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
	import { TEXT_SEARCH_DEBOUNCE_MS } from '$lib/metrics';

	let app = $state<CanvasApp | undefined>();
	let stats = $state<CanvasStats | null>(null);
	let tree = $state.raw<LaidOutTree | null>(null);
	let busy = $state(false);
	let error = $state<string | null>(null);
	let ctx = $state<{ x: number; y: number; path: string | null } | null>(null);
	let videoOpen = $state(false);
	let demos = $state<DemoRepo[]>([]);
	let notice = $state<string | null>(null);
	let noticeTimer = 0;

	function say(message: string | null, hold = 6000) {
		notice = message;
		clearTimeout(noticeTimer);
		if (message && hold > 0) {
			noticeTimer = setTimeout(() => (notice = null), hold) as unknown as number;
		}
	}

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
	let unwatch: UnlistenFn | null = null;

	const fileName = (p: string) => p.split('/').pop() ?? p;

	function handOver(path: string, to: (path: string) => Promise<unknown>) {
		if (!inTauri() || !loadedRoot()) return;
		to(path).catch((e) => {
			error = e instanceof Error ? e.message : String(e);
		});
	}
	const openFile = (path: string) => handOver(path, openInEditor);

	let modeKey = $derived(
		`${project.groups.map((g) => `${g.id}:${g.mode}`).join(',')}|${project.viewRoot}`
	);

	function rebuild(keepView = true) {
		if (!app) return;
		if (fixtureLoaded()) openFixture(app, keepView);
		else if (loadedRoot()) openLoaded(app, keepView);
		else openSynthetic(app, false, keepView);
		if (project.viewRoot && tree?.root.children.length === 0) {
			setRoot('');
			return;
		}
		if (query) onSearch(query);
	}

	function setRoot(dir: string) {
		project.setViewRoot(dir);
		lastModeKey = modeKey;
		rebuild();
		app?.fit();
	}

	let lastModeKey = '';
	$effect(() => {
		if (!app || !modeKey) return;
		if (modeKey === lastModeKey) return;
		lastModeKey = modeKey;
		rebuild();
	});

	let lastExpand = ui.expandDocuments;
	$effect(() => {
		const on = ui.expandDocuments;
		if (!app || on === lastExpand) return;
		lastExpand = on;
		rebuild();
	});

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
		if (app) void fillRepo(app).catch((e) => (error = e instanceof Error ? e.message : String(e)));
	}

	async function openFolder(path?: string) {
		if (!app || busy) return;
		if (!inTauri()) {
			openSynthetic(app, true);
			return;
		}
		const target = path ?? (await pickFolder());
		if (!target) return;
		busy = true;
		error = null;
		try {
			unwatch?.();
			unwatch = null;
			await stopWatching();

			project.recall(target);
			lastExpand = ui.expandDocuments;

			await loadRepo(target);
			await loadHistory();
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
			unwatch = await watchRepo(canvas).catch((e) => {
				console.warn('watch failed', e);
				return null;
			});
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
	}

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

	$effect(() => {
		const a = app;
		ui.repaint = a ? () => a.repaintTheme() : null;
	});

	$effect(() => {
		app?.setLanguageTint(ui.tintLanguages);
	});

	$effect(() => {
		app?.setDirLabels(ui.dirLabels);
	});

	$effect(() => {
		const handle = (window as unknown as { __sanity?: Record<string, unknown> }).__sanity;
		if (app && handle) handle.history = history;
	});

	let contextLost = $state(false);

	let started = false;
	$effect(() => {
		if (!app || started) return;
		started = true;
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
		if (syntheticQuery()) {
			openSynthetic(app, true);
			return;
		}
		if (!inTauri()) {
			void loadDemoIndex().then((list) => {
				demos = list;
				if (list.length > 0) return openDemo(demoName() ?? list[0].id);
				if (app) openSynthetic(app, true);
			});
			return;
		}
		startup().then((s) => {
			const bands = s.lod ? bandsFromQuery(`?lod=${s.lod}`) : null;
			if (bands) setBands(bands);
			if (s.repo) openFolder(s.repo);
			else if (app && project.groups.length === 0) openSynthetic(app, true);
		});
	});

	let hover = $state<string | null>(null);
	let query = $state('');
	let matches = $state(0);
	let hitShown = $state(0);
	let hitTotal = $state(0);
	let hitFiles = $state(0);
	let at = $state(0);
	let toolbar: ReturnType<typeof Toolbar> | null = $state(null);
	let findTimer = 0;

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

	function onSearch(q: string) {
		query = q;
		matches = app?.search(q).length ?? 0;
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
		}, TEXT_SEARCH_DEBOUNCE_MS) as unknown as number;
	}

	function step(by: number) {
		if (!app || stepCount === 0) return;
		const next = at === 0 && by > 0 ? 1 : at + by;
		const wrapped = ((next - 1 + stepCount) % stepCount) + 1;
		at = wrapped;
		app.focusMatch(wrapped - 1);
	}

	function onKeyDown(e: KeyboardEvent) {
		if (e.target instanceof HTMLInputElement) return;
		if (videoOpen) return;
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
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		if (e.key === 'f' || e.key === ' ') {
			e.preventDefault();
			app?.fit();
		}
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
