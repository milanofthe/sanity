<script lang="ts">
	import TreeRow from '$lib/ui/TreeRow.svelte';
	import { crumbsTo, draggedWidth, settledWidth, treeChildren, type TreeEntry } from '$lib/filetree';
	import { dirColours, dirNameColour } from '$lib/canvas/colour';
	import { css, readPalette, tokenValue, type ThemeId } from '$lib/theme';
	import type { LaidOutTree } from '$lib/canvas/app';
	import type { DirNode } from '$lib/canvas/layout/tree';

	let {
		tree,
		root,
		name,
		expanded,
		width,
		theme,
		onresize,
		onfly,
		onroot,
		onfit
	}: {
		tree: LaidOutTree | null;
		root: string;
		name: string;
		expanded: boolean;
		width: number;
		theme: ThemeId;
		onresize?: (width: number | null) => void;
		onfly?: (path: string, folder: boolean) => void;
		onroot?: (dir: string) => void;
		onfit?: () => void;
	} = $props();

	let open = $state.raw(new Set<string>());

	const crumbs = $derived(crumbsTo(root, name));
	const palette = $derived.by(() => {
		void theme;
		return readPalette();
	});

	const bounds = $derived.by(() => {
		void theme;
		return { rail: tokenValue('--w-rail'), min: tokenValue('--w-tree-min'), max: tokenValue('--w-tree-max') };
	});
	const openWidth = $derived(Math.min(bounds.max, Math.max(bounds.min, width)));
	let dragged = $state<number | null>(null);
	let grabbed: { x: number; from: number; moved: boolean } | null = null;
	const shown = $derived(dragged ?? (expanded ? openWidth : bounds.rail));
	const showing = $derived(dragged !== null ? dragged > bounds.rail : expanded);

	function grab(e: PointerEvent) {
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		grabbed = { x: e.clientX, from: shown, moved: false };
	}

	function drag(e: PointerEvent) {
		if (!grabbed) return;
		const dx = e.clientX - grabbed.x;
		if (dx === 0 && !grabbed.moved) return;
		grabbed.moved = true;
		dragged = draggedWidth(grabbed.from + dx, bounds);
	}

	function release() {
		if (!grabbed) return;
		const { moved } = grabbed;
		grabbed = null;
		if (moved && dragged !== null) onresize?.(settledWidth(dragged, bounds));
		else if (!expanded) onresize?.(openWidth);
		dragged = null;
	}

	function step(e: KeyboardEvent) {
		const by = tokenValue('--sp-4');
		if (e.key === 'Enter') onresize?.(expanded ? null : openWidth);
		else if (e.key === 'ArrowRight') onresize?.(expanded ? Math.min(bounds.max, openWidth + by) : openWidth);
		else if (e.key === 'ArrowLeft') onresize?.(expanded && openWidth - by >= bounds.min ? openWidth - by : null);
		else return;
		e.preventDefault();
		e.stopPropagation();
	}

	function toggle(path: string) {
		const next = new Set(open);
		if (!next.delete(path)) next.add(path);
		open = next;
	}

	function colours(e: TreeEntry): { ink: string | null; line: string | null } {
		if (!e.dir) return { ink: null, line: null };
		const hue = tree?.hues.get(e.path) ?? -1;
		const frame = dirColours(palette, hue, e.layoutDepth);
		const name = dirNameColour(palette, hue);
		return { ink: name === null ? null : css(name), line: frame.coloured ? css(frame.edge) : null };
	}
</script>

{#snippet branch(dir: DirNode, level: number)}
	{@const entries = treeChildren(dir)}
	{#each entries as e, i (e.path)}
		{@const sub = e.dir}
		{@const c = colours(e)}
		<TreeRow
			label={e.name}
			{level}
			last={i === entries.length - 1}
			open={sub ? open.has(e.path) : null}
			ink={c.ink}
			line={c.line}
			faint={e.stub}
			action={sub ? { text: 'root', label: `Draw ${e.name} as the root` } : undefined}
			onclick={() => onfly?.(e.path, sub !== null)}
			ontoggle={() => toggle(e.path)}
			onaction={() => onroot?.(e.path)}
		>
			{#if sub}{@render branch(sub, level + 1)}{/if}
		</TreeRow>
	{/each}
{/snippet}

<aside class="file-tree" class:expanded={showing} class:dragging={dragged !== null} style:--tree-width={`${shown}px`}>
	{#if showing}
		<div class="head">
			<nav class="crumbs" aria-label="Rendering root">
				{#each crumbs as c, i (c.path)}
					{#if i > 0}<span class="sep">/</span>{/if}
					{#if i === crumbs.length - 1}
						<button class="crumb here" title="Fit {c.name}" onclick={() => onfit?.()}>{c.name}</button>
					{:else}
						<button class="crumb" title="Draw {c.name} as the root" onclick={() => onroot?.(c.path)}>{c.name}</button>
					{/if}
				{/each}
			</nav>
		</div>
	{/if}
	{#if showing && tree}
		<div class="rows" role="tree" aria-label="Files">
			{@render branch(tree.root, 1)}
		</div>
	{/if}
	<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
	<div
		class="handle"
		class:active={dragged !== null}
		role="separator"
		aria-orientation="vertical"
		aria-label="File tree width, Cmd or Ctrl and B"
		aria-valuenow={Math.round(shown)}
		aria-valuemin={bounds.rail}
		aria-valuemax={bounds.max}
		tabindex="0"
		onpointerdown={grab}
		onpointermove={drag}
		onpointerup={release}
		onpointercancel={release}
		onkeydown={step}
	></div>
</aside>

<style>
	.file-tree {
		position: relative;
		display: flex;
		flex-direction: column;
		width: var(--tree-width);
		min-height: 0;
		background: var(--bg-panel);
		user-select: none;
		overflow: hidden;
		transition: width var(--dur-2) ease-out;
	}
	.file-tree.dragging {
		transition: none;
	}
	.head {
		display: flex;
		align-items: stretch;
		padding-left: var(--sp-2);
		border-bottom: var(--sep-w) solid var(--border);
	}
	.handle {
		position: absolute;
		top: 0;
		bottom: 0;
		right: 0;
		width: var(--sp-2);
		cursor: col-resize;
		touch-action: none;
		outline: none;
		z-index: var(--z-labels);
	}
	.file-tree:not(.expanded) .handle {
		width: 100%;
	}
	.handle::after {
		content: '';
		position: absolute;
		top: 0;
		bottom: 0;
		right: 0;
		width: calc(2 * var(--sep-w));
		background: var(--border);
		transition: background var(--dur-1);
	}
	.handle:hover::after,
	.handle:focus-visible::after,
	.handle.active::after {
		background: var(--accent);
	}
	.crumbs {
		display: flex;
		flex: 1;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--sp-0);
		min-width: 0;
		min-height: var(--h-row);
		padding: var(--sp-0) var(--sp-2) var(--sp-0) 0;
		font-family: var(--font-mono);
		font-size: var(--fs-xs);
		color: var(--text-faint);
	}
	.crumb {
		padding: var(--sp-0) var(--sp-1);
		color: var(--text-dim);
	}
	.crumb:hover {
		background: var(--bg-hover);
		color: var(--text);
	}
	.crumb.here {
		color: var(--text);
		font-weight: 600;
	}
	.rows {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: var(--sp-1) 0;
	}
</style>
