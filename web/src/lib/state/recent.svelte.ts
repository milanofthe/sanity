import type { ViewMode } from './project.svelte';

const KEY = 'sanity.recent';
const MAX = 8;

export interface Settings {
	modes: Record<string, ViewMode>;
	includeIgnored: boolean;
	tintLanguages: boolean;
	dirLabels: boolean;
	historyFollow: boolean;
	expandDocuments: boolean;
	viewRoot?: string;
}

interface Entry {
	root: string;
	settings: Settings;
}

function read(): Entry[] {
	try {
		const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
		return Array.isArray(v) ? v.filter((e) => typeof e?.root === 'string' && e.settings) : [];
	} catch {
		return [];
	}
}

class RecentState {
	entries = $state<Entry[]>(read());
	roots = $derived(this.entries.map((e) => e.root));
	current = '';

	settings(root: string): Settings | undefined {
		return this.entries.find((e) => e.root === root)?.settings;
	}

	opened(root: string, settings: Settings) {
		this.current = root;
		this.store([{ root, settings }, ...this.entries.filter((e) => e.root !== root)].slice(0, MAX));
	}

	set(patch: Partial<Settings>) {
		if (!this.current) return;
		this.store(
			this.entries.map((e) =>
				e.root === this.current ? { root: e.root, settings: { ...e.settings, ...patch } } : e
			)
		);
	}

	private store(entries: Entry[]) {
		this.entries = entries;
		try {
			localStorage.setItem(KEY, JSON.stringify(entries));
		} catch {}
	}
}

export const recent = new RecentState();
