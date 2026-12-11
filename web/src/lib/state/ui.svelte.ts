import { applyTheme, storedTheme, type ThemeId } from '$lib/theme';
import { isWebKitGTK } from '$lib/platform';
import { recent, type Settings } from './recent.svelte';

const NARROW_PX = 640;

const TINT_KEY = 'sanity.tintLanguages';
const LABELS_KEY = 'sanity.dirLabels';
const FOLLOW_KEY = 'sanity.historyFollow';
const EXPAND_KEY = 'sanity.expandDocuments';
const SIDEBAR_KEY = 'sanity.sidebar';
const SIDEBAR_WIDTH_KEY = 'sanity.sidebarWidth';

function storedFlag(key: string, fallback = false): boolean {
	try {
		const v = localStorage.getItem(key);
		return v === null ? fallback : v === '1';
	} catch {
		return fallback;
	}
}

function storedNumber(key: string): number {
	try {
		return Number(localStorage.getItem(key)) || 0;
	} catch {
		return 0;
	}
}

function storeFlag(key: string, on: boolean): void {
	store(key, on ? '1' : '0');
}

function store(key: string, value: string): void {
	try {
		localStorage.setItem(key, value);
	} catch {}
}

class UiState {
	theme = $state<ThemeId>(storedTheme());
	openMenu = $state<'project' | 'files' | 'view' | 'theme' | 'all' | null>(null);
	narrow = $state(false);
	tintLanguages = $state(storedFlag(TINT_KEY));
	dirLabels = $state(storedFlag(LABELS_KEY));
	historyFollow = $state(storedFlag(FOLLOW_KEY, true));
	expandDocuments = $state(storedFlag(EXPAND_KEY));
	sidebar = $state(storedFlag(SIDEBAR_KEY));
	sidebarWidth = $state(storedNumber(SIDEBAR_WIDTH_KEY));

	repaint: (() => void) | null = null;

	watchWidth(): void {
		const q = matchMedia(`(max-width: ${NARROW_PX}px)`);
		const follow = () => {
			this.narrow = q.matches;
			this.openMenu = null;
		};
		follow();
		q.addEventListener('change', follow);
	}

	setTheme(id: ThemeId) {
		const change = () => {
			this.theme = id;
			applyTheme(id);
			this.repaint?.();
		};
		const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
		/* WebKitGTK composites a view transition even without accelerated compositing, which it runs
		   without on NVIDIA and wherever GTK has no GL, and the window crashes. */
		if (still || isWebKitGTK() || typeof document.startViewTransition !== 'function') {
			change();
			return;
		}
		document.startViewTransition(change);
	}

	setTintLanguages(on: boolean) {
		this.tintLanguages = on;
		storeFlag(TINT_KEY, on);
		recent.set({ tintLanguages: on });
	}

	setDirLabels(on: boolean) {
		this.dirLabels = on;
		storeFlag(LABELS_KEY, on);
		recent.set({ dirLabels: on });
	}

	setHistoryFollow(on: boolean) {
		this.historyFollow = on;
		storeFlag(FOLLOW_KEY, on);
		recent.set({ historyFollow: on });
	}

	setSidebar(on: boolean) {
		this.sidebar = on;
		storeFlag(SIDEBAR_KEY, on);
	}

	setSidebarWidth(px: number) {
		this.sidebarWidth = px;
		store(SIDEBAR_WIDTH_KEY, `${px}`);
	}

	setExpandDocuments(on: boolean) {
		this.expandDocuments = on;
		storeFlag(EXPAND_KEY, on);
		recent.set({ expandDocuments: on });
	}

	adopt(s: Settings) {
		this.tintLanguages = s.tintLanguages;
		this.dirLabels = s.dirLabels;
		this.historyFollow = s.historyFollow;
		this.expandDocuments = s.expandDocuments;
	}

	apply() {
		applyTheme(this.theme);
	}
}

export const ui = new UiState();
