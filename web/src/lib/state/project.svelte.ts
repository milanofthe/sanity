import { within } from '$lib/canvas/dirlabels';
import { recent, type Settings } from './recent.svelte';
import { ui } from './ui.svelte';

export type ViewMode = 'full' | 'reduced' | 'off';

const IGNORED_KEY = 'sanity.includeIgnored';

function storedFlag(key: string): boolean {
	try {
		return localStorage.getItem(key) === '1';
	} catch {
		return false;
	}
}

export const VIEW_MODES: { id: ViewMode; label: string; title: string }[] = [
	{ id: 'full', label: 'Full', title: 'Draw the file contents' },
	{ id: 'reduced', label: 'Stub', title: 'Show that the file exists, without its contents' },
	{ id: 'off', label: 'Off', title: 'Leave the file out of the layout' }
];

export interface FileGroup {
	id: string;
	files: number;
	lines: number;
	lang?: number;
	mode: ViewMode;
}

const MINOR_LINE_SHARE = 0.005;
const MINOR_FILE_SHARE = 0.02;

class ProjectState {
	root = $state<string>('');
	synthetic = $state(false);
	demo = $state(false);
	groups = $state<FileGroup[]>([]);
	viewRoot = $state('');

	includeIgnored = $state(storedFlag(IGNORED_KEY));
	ignoredTotal = $state(0);
	ignoredShown = $state(0);

	setIncludeIgnored(on: boolean) {
		this.includeIgnored = on;
		try {
			localStorage.setItem(IGNORED_KEY, on ? '1' : '0');
		} catch {}
		recent.set({ includeIgnored: on });
	}

	recall(root: string) {
		const s = recent.settings(root);
		if (!s) return;
		this.includeIgnored = s.includeIgnored;
		ui.adopt(s);
	}

	private settings(): Settings {
		return {
			modes: Object.fromEntries(
				this.groups.filter((g) => g.mode !== 'full').map((g) => [g.id, g.mode])
			),
			includeIgnored: this.includeIgnored,
			tintLanguages: ui.tintLanguages,
			dirLabels: ui.dirLabels,
			historyFollow: ui.historyFollow,
			expandDocuments: ui.expandDocuments,
			viewRoot: this.viewRoot
		};
	}

	setIgnoredCounts(total: number, shown: number) {
		this.ignoredTotal = total;
		this.ignoredShown = shown;
	}

	reading = $state<{ read: number; total: number } | null>(null);

	watching = $state(false);
	watchError = $state<string | null>(null);
	watchBehind = $state(false);
	catchingUp = $state(false);
	changed = $state(0);
	lastChangeAt = $state(0);

	totalLines = $derived(this.groups.reduce((s, g) => s + g.lines, 0));
	shownLines = $derived(
		this.groups.filter((g) => g.mode === 'full').reduce((s, g) => s + g.lines, 0)
	);
	stubbedLines = $derived(
		this.groups.filter((g) => g.mode === 'reduced').reduce((s, g) => s + g.lines, 0)
	);
	load(root: string, rows: Omit<FileGroup, 'mode'>[], synthetic = false, demo = false) {
		this.root = root;
		this.synthetic = synthetic;
		this.demo = demo;
		this.group(rows);
		this.viewRoot = '';
		if (synthetic || demo || !root) {
			recent.current = '';
			return;
		}
		const kept = recent.settings(root);
		for (const g of this.groups) g.mode = kept?.modes[g.id] ?? 'full';
		this.viewRoot = kept?.viewRoot ?? '';
		recent.opened(root, this.settings());
	}

	private group(rows: Omit<FileGroup, 'mode'>[]) {
		const total = rows.reduce((s, r) => s + r.lines, 0) || 1;
		const totalFiles = rows.reduce((s, r) => s + r.files, 0) || 1;
		const groups: FileGroup[] = [];
		let minor: FileGroup | null = null;

		for (const r of [...rows].sort((a, b) => b.lines - a.lines)) {
			if (r.lines / total < MINOR_LINE_SHARE && r.files / totalFiles < MINOR_FILE_SHARE) {
				minor ??= { id: 'other', files: 0, lines: 0, lang: 0, mode: 'full' };
				minor.files += r.files;
				minor.lines += r.lines;
				continue;
			}
			groups.push({ ...r, mode: 'full' });
		}
		if (minor && minor.files > 0) groups.push(minor);
		this.groups = groups;
	}

	sawChanges(changed: number) {
		this.changed = changed;
		this.lastChangeAt = performance.now();
	}

	refreshGroups(rows: Omit<FileGroup, 'mode'>[]) {
		const chosen = new Map(this.groups.map((g) => [g.id, g.mode]));
		this.group(rows);
		for (const g of this.groups) {
			const was = chosen.get(g.id);
			if (was) g.mode = was;
		}
	}

	mode(id: string): ViewMode {
		return this.groups.find((g) => g.id === id)?.mode ?? 'full';
	}

	setMode(id: string, mode: ViewMode) {
		this.groups = this.groups.map((g) => (g.id === id ? { ...g, mode } : g));
		recent.set({ modes: this.settings().modes });
	}

	setAll(mode: ViewMode) {
		this.groups = this.groups.map((g) => ({ ...g, mode }));
		recent.set({ modes: this.settings().modes });
	}

	setViewRoot(dir: string) {
		this.viewRoot = dir;
		recent.set({ viewRoot: dir });
	}

	laysOut(path: string): boolean {
		return this.modeForPath(path) !== 'off';
	}

	modeForPath(path: string): ViewMode {
		if (!within(path, this.viewRoot)) return 'off';
		const dot = path.lastIndexOf('.');
		const slash = path.lastIndexOf('/');
		const ext = dot > slash ? path.slice(dot + 1) : '(none)';
		const hit = this.groups.find((g) => g.id === ext);
		if (hit) return hit.mode;
		return this.groups.find((g) => g.id === 'other')?.mode ?? 'full';
	}
}

export const project = new ProjectState();
