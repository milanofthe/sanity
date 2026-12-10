// The open project: which folder, what is in it, and how much of each file
// type to draw.
//
// The three view modes are the reason this state exists. A binary
// include/exclude is not enough for a structural overview: a repository whose
// generated JSON outweighs its source by fifty to one has to be readable
// without pretending the JSON is not there. So a file type can be drawn in
// full, kept as a placeholder that shows the file exists without claiming any
// area proportional to its size, or dropped entirely.

import { within } from '$lib/canvas/dirlabels';
import { recent, type Settings } from './recent.svelte';
import { ui } from './ui.svelte';

export type ViewMode = 'full' | 'reduced' | 'off';

/** Where the ignored-files switch is kept between sessions. */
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
	/** Extension without the dot, or `(none)` for extensionless files. */
	id: string;
	files: number;
	lines: number;
	/** Language id this extension is read under, 0 for one nothing claims.
	 *  The picker turns it into a family colour, which is the same colour the
	 *  canvas tints the file with. */
	lang?: number;
	/** Set by the scan when this group was classified as generated; the string
	 *  is the reason, so the UI can say why rather than just hiding things. */
	mode: ViewMode;
}

/** Groups below this share of the repository are folded into one row, so the
 *  picker does not become a list of forty one-file extensions. */
const MINOR_LINE_SHARE = 0.005;
/** And the same for file count, which is what a group of pictures has instead
 *  of lines. */
const MINOR_FILE_SHARE = 0.02;

class ProjectState {
	/** Absolute path of the open folder, or a label in synthetic mode. */
	root = $state<string>('');
	/** Set when the canvas is showing generated data rather than a real repo. */
	synthetic = $state(false);
	/** Set when the canvas is showing one of the repositories baked into the
	 *  web build: real code, but a snapshot with no folder behind it, so
	 *  nothing that writes or watches applies. */
	demo = $state(false);
	groups = $state<FileGroup[]>([]);
	viewRoot = $state('');

	/**
	 * Take in the files git ignores.
	 *
	 * Off by default, and a filter rather than a wall: what git ignores is
	 * usually build output, and this repository's is 83,014 files and ten
	 * gigabytes of it. But "usually" is not "always", and a folder you cannot
	 * see because of a rule in a file somewhere is the kind of thing this app
	 * exists to prevent.
	 *
	 * On, they arrive as placeholders: listed and laid out, never read.
	 * Reading them is what makes the switch unusable, measured on this
	 * machine's home folder: 12 seconds and two million lines of node_modules
	 * against the twenty thousand the project itself has. Listed only, the
	 * same folder is a `git ls-files` and a layout, and 20,000 placeholders
	 * lay out in 85 ms.
	 */
	includeIgnored = $state(storedFlag(IGNORED_KEY));
	/** How many files git ignores in the open folder, and how many of them the
	 *  scan took; the cap is in the backend. */
	ignoredTotal = $state(0);
	ignoredShown = $state(0);

	setIncludeIgnored(on: boolean) {
		this.includeIgnored = on;
		try {
			localStorage.setItem(IGNORED_KEY, on ? '1' : '0');
		} catch {
			// A session without storage keeps it for as long as it runs.
		}
		recent.set({ includeIgnored: on });
	}

	/** Take the switches a folder was last shown with, before it is scanned:
	 *  whether the files git ignores are listed is part of the scan. The file
	 *  types follow in `load`, once there are groups to set. */
	recall(root: string) {
		const s = recent.settings(root);
		if (!s) return;
		this.includeIgnored = s.includeIgnored;
		ui.adopt(s);
	}

	/** What is chosen for the folder on screen, as `recent` keeps it. */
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

	/** How far reading the open folder is, while it is being read: files
	 *  read of all of them. The layout is up before this starts, from
	 *  estimates, and the panels fill in as it goes; see `fillRepo`. */
	reading = $state<{ read: number; total: number } | null>(null);

	/** True while a file watcher is running on the open folder. Shown in the
	 *  status bar, because the difference between a live view and a snapshot is
	 *  not something you can see by looking at the canvas. */
	watching = $state(false);
	/** Why the folder is not being watched, when the backend could not start a
	 *  watcher on it. The view still works, it just is not live, and that
	 *  difference is invisible on the canvas: without this the panels simply
	 *  stop flashing and nothing says why. Cleared when a folder is opened. */
	watchError = $state<string | null>(null);
	/** A change arrived that could not be applied, so what is on screen may
	 *  be behind the folder until it has been compared again. */
	watchBehind = $state(false);
	/** The folder is being compared with what is on screen; see
	 *  `resyncWatch`. */
	catchingUp = $state(false);
	/** Files with a change on screen right now. */
	changed = $state(0);
	/** When the last batch of changes arrived, as a performance timestamp, or
	 *  0 if none has. */
	lastChangeAt = $state(0);

	totalLines = $derived(this.groups.reduce((s, g) => s + g.lines, 0));
	shownLines = $derived(
		this.groups.filter((g) => g.mode === 'full').reduce((s, g) => s + g.lines, 0)
	);
	/** Lines drawn as stubs rather than in full. */
	stubbedLines = $derived(
		this.groups.filter((g) => g.mode === 'reduced').reduce((s, g) => s + g.lines, 0)
	);
	/** Take a scanned folder, with the file types drawn as they were the last
	 *  time it was open. */
	load(root: string, rows: Omit<FileGroup, 'mode'>[], synthetic = false, demo = false) {
		this.root = root;
		this.synthetic = synthetic;
		this.demo = demo;
		this.group(rows);
		this.viewRoot = '';
		// Only real folders are remembered: the list exists to reopen one, and
		// neither a generated repo nor a demo snapshot is a folder.
		if (synthetic || demo || !root) {
			recent.current = '';
			return;
		}
		const kept = recent.settings(root);
		for (const g of this.groups) g.mode = kept?.modes[g.id] ?? 'full';
		this.viewRoot = kept?.viewRoot ?? '';
		recent.opened(root, this.settings());
	}

	/** Build the picker rows from a scan, every type drawn in full. */
	private group(rows: Omit<FileGroup, 'mode'>[]) {
		const total = rows.reduce((s, r) => s + r.lines, 0) || 1;
		const totalFiles = rows.reduce((s, r) => s + r.files, 0) || 1;
		const groups: FileGroup[] = [];
		let minor: FileGroup | null = null;

		for (const r of [...rows].sort((a, b) => b.lines - a.lines)) {
			// By lines, or by file count for the ones that have no lines at all:
			// a project's 47 images are 0 percent of its text and an eighth of
			// its files, and folding them into "other" would leave no way to
			// turn them off.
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

	/** Record that a batch of changes arrived, for the status bar. */
	sawChanges(changed: number) {
		this.changed = changed;
		this.lastChangeAt = performance.now();
	}

	/**
	 * Take a new set of rows while keeping what the user chose.
	 *
	 * Used when the watcher adds or removes a file: the counts move, but a
	 * group the user switched to reduced has to stay reduced.
	 */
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

	/** Mode for a path: off outside the rendering root, otherwise by
	 *  extension. The layout asks this per file. */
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
