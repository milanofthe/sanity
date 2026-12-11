<script lang="ts">
	import type { CanvasStats } from '$lib/canvas/app';
	import { project } from '$lib/state/project.svelte';
	import { ui } from '$lib/state/ui.svelte';

	let {
		stats,
		hover = null,
		error = null,
		notice = null,
		contextLost = false,
		onresync
	}: {
		stats: CanvasStats | null;
		hover?: string | null;
		error?: string | null;
		notice?: string | null;
		contextLost?: boolean;
		onresync?: () => void;
	} = $props();

	const CRUMB_CHARS = 44;
	const cut = $derived(hover ? hover.lastIndexOf('/') + 1 : 0);
	const hoverName = $derived(hover ? hover.slice(cut) : '');
	const hoverDir = $derived.by(() => {
		if (!hover) return '';
		const dir = hover.slice(0, cut);
		const room = CRUMB_CHARS - hoverName.length;
		if (dir.length <= room) return dir;
		return room > 3 ? `..${dir.slice(dir.length - (room - 2))}` : '';
	});

	const n = (v: number) => v.toLocaleString('en-US');

	const RECENT_MS = 8000;
	let now = $state(performance.now());
	$effect(() => {
		if (!project.watching) return;
		const id = setInterval(() => (now = performance.now()), 1000);
		return () => clearInterval(id);
	});
	let loading = $derived.by(() => {
		const r = project.reading;
		if (r && r.total > 0) {
			return { share: r.read / r.total, label: `reading ${n(r.read)} of ${n(r.total)} files` };
		}
		if (stats && stats.indexing > 0) {
			return { share: stats.indexing, label: `preparing ${Math.round(stats.indexing * 100)}%` };
		}
		return null;
	});
	let justChanged = $derived(
		project.lastChangeAt > 0 && now - project.lastChangeAt < RECENT_MS
	);
</script>

<footer class:narrow={ui.narrow}>
	{#if loading}
		<span
			class="progress"
			role="progressbar"
			aria-label={loading.label}
			aria-valuemin={0}
			aria-valuemax={1}
			aria-valuenow={loading.share}
			style:width={`${(loading.share * 100).toFixed(1)}%`}
		></span>
	{/if}
	{#if error}
		<span class="group err" title={error}>{error}</span>
	{:else if notice}
		<span class="group note" title={notice}>{notice}</span>
	{/if}
	{#if stats}
		<span class="group">
			<b>{n(stats.files)}</b> files
			<span class="dot">·</span>
			<b>{n(stats.totalLines)}</b> lines
			{#if project.stubbedLines > 0}
				<span class="dot">·</span>
				<span class="dim">{n(project.stubbedLines)} stubbed</span>
			{/if}
		</span>
		<span class="group tech">
			lod <b>{stats.lod}</b>
			<span class="dot">·</span>
			{stats.pxPerLine.toFixed(2)} px/line
			<span class="dot">·</span>
			<span class="dim" title="Hand-over bands in px/line: tokens, then text">
				{stats.bands}
			</span>
			<span class="dot">·</span>
			{n(stats.visibleFiles)} visible
		</span>
		{#if project.watching || project.watchError}
			<button
				class="group live"
				class:err={project.watchError !== null || project.watchBehind}
				disabled={project.catchingUp}
				title={project.watchError
					? `${project.watchError}. Click to try again`
					: project.watchBehind
						? 'A change could not be shown. Click to compare the folder again'
						: 'Watching the folder for saves. Click to compare it again'}
				onclick={() => onresync?.()}
			>
				<span class="pip" class:hot={justChanged && !project.watchBehind}></span>
				{#if project.catchingUp}
					catching up
				{:else if project.watchError}
					not live: {project.watchError}
				{:else if project.watchBehind}
					behind
				{:else}
					live
				{/if}
				{#if project.watching && project.changed > 0}
					<span class="dot">·</span>
					<b>{n(project.changed)}</b> changed
				{/if}
			</button>
		{/if}
		<span class="spacer"></span>
		{#if contextLost}
			<span class="group accent">graphics context lost, waiting for it to come back</span>
		{/if}
		{#if hover}
			<span class="group crumb" title={hover}>
				<span class="dim">{hoverDir}</span>{hoverName}
			</span>
		{/if}
		{#if loading}
			<span class="group">{loading.label}</span>
		{/if}
		<span class="group dim tech">
			fill {Math.round(stats.fill * 100)}%
			<span class="dot">·</span>
			{n(stats.quads)} quads
			<span class="dot">·</span>
			{stats.cpuMs.toFixed(2)} ms cpu
			<span class="dot">·</span>
			{stats.frameMs.toFixed(1)} ms frame
			<span class="dot">·</span>
			{stats.vramMb.toFixed(0)} MB
		</span>
	{/if}
</footer>

<style>
	.progress {
		position: absolute;
		top: 0;
		left: 0;
		height: var(--sp-0);
		background: var(--accent);
		transition: width var(--dur-2) ease-out;
	}
	.narrow .tech {
		display: none;
	}
	footer {
		position: relative;
		display: flex;
		align-items: center;
		min-width: 0;
		overflow: hidden;
		gap: var(--sp-4);
		padding: 0 var(--sp-3);
		background: var(--bg-panel);
		border-top: var(--sep-w) solid var(--border);
		font-family: var(--font-ui);
		font-size: var(--fs-xs);
		font-weight: 500;
		color: var(--text-dim);
		font-variant-numeric: tabular-nums;
		z-index: var(--z-chrome);
		user-select: none;
	}
	.group {
		display: inline-flex;
		align-items: center;
		gap: var(--sp-1);
		white-space: nowrap;
	}
	b {
		color: var(--text);
		font-weight: 600;
	}
	.crumb {
		font-family: var(--font-mono);
		white-space: nowrap;
		gap: 0;
	}
	.dot {
		color: var(--text-faint);
	}
	.dim {
		color: var(--text-faint);
	}
	.accent {
		color: var(--accent);
	}
	.pip {
		width: var(--sp-2);
		height: var(--sp-2);
		border-radius: 50%;
		border: var(--sep-w) solid var(--text-faint);
	}
	.live {
		font: inherit;
		color: inherit;
		background: none;
		border: 0;
		padding: 0;
		cursor: pointer;
	}
	.live:hover:not(:disabled) {
		color: var(--text);
	}
	.live:disabled {
		cursor: default;
	}
	.err .pip {
		border-color: var(--error);
	}
	.pip.hot {
		background: var(--accent);
		border-color: var(--accent);
	}
	.err {
		color: var(--error);
		max-width: 50ch;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.note {
		color: var(--accent);
		max-width: 60ch;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.spacer {
		flex: 1;
	}
</style>
