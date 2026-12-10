<script lang="ts">
	import TreeRow from '$lib/ui/TreeRow.svelte';
	import { crumbsTo, treeRows } from '$lib/filetree';
	import { dataColour } from '$lib/theme';
	import type { LaidOutTree } from '$lib/canvas/app';

	let {
		tree,
		root,
		name,
		onfly,
		onroot,
		onfit
	}: {
		tree: LaidOutTree | null;
		root: string;
		name: string;
		onfly?: (path: string, folder: boolean) => void;
		onroot?: (dir: string) => void;
		onfit?: () => void;
	} = $props();

	let open = $state.raw(new Set<string>());

	const rows = $derived(tree ? treeRows(tree.root, open) : []);
	const crumbs = $derived(crumbsTo(root, name));

	function toggle(path: string) {
		const next = new Set(open);
		if (!next.delete(path)) next.add(path);
		open = next;
	}

	function swatch(path: string): string | null {
		const hue = tree?.hues.get(path) ?? -1;
		return hue >= 0 ? dataColour(hue) : null;
	}
</script>

<aside class="file-tree">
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
	<div class="rows" role="tree" aria-label="Files">
		{#each rows as r (r.path)}
			<TreeRow
				label={r.name}
				depth={r.depth}
				open={r.folder ? r.open : null}
				swatch={r.folder ? swatch(r.path) : null}
				faint={r.stub}
				action={r.folder ? { icon: 'subtree', label: `Draw ${r.name} as the root` } : undefined}
				onclick={() => onfly?.(r.path, r.folder)}
				ontoggle={() => toggle(r.path)}
				onaction={() => onroot?.(r.path)}
			/>
		{/each}
	</div>
</aside>

<style>
	.file-tree {
		display: flex;
		flex-direction: column;
		width: var(--w-menu-m);
		min-height: 0;
		background: var(--bg-panel);
		border-right: var(--sep-w) solid var(--border);
		user-select: none;
	}
	.crumbs {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--sp-0);
		padding: var(--sp-1) var(--sp-2);
		border-bottom: var(--sep-w) solid var(--border);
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
