<script lang="ts">
	import IconButton from '$lib/ui/IconButton.svelte';
	import TreeRow from '$lib/ui/TreeRow.svelte';
	import { crumbsTo, treeRows, type TreeRow as Row } from '$lib/filetree';
	import { dirColours } from '$lib/canvas/colour';
	import { css, readPalette, type ThemeId } from '$lib/theme';
	import type { LaidOutTree } from '$lib/canvas/app';

	let {
		tree,
		root,
		name,
		expanded,
		theme,
		ontoggle,
		onfly,
		onroot,
		onfit
	}: {
		tree: LaidOutTree | null;
		root: string;
		name: string;
		expanded: boolean;
		theme: ThemeId;
		ontoggle?: () => void;
		onfly?: (path: string, folder: boolean) => void;
		onroot?: (dir: string) => void;
		onfit?: () => void;
	} = $props();

	let open = $state.raw(new Set<string>());

	const rows = $derived(tree && expanded ? treeRows(tree.root, open) : []);
	const crumbs = $derived(crumbsTo(root, name));
	const palette = $derived.by(() => {
		void theme;
		return readPalette();
	});

	function toggle(path: string) {
		const next = new Set(open);
		if (!next.delete(path)) next.add(path);
		open = next;
	}

	function ink(r: Row): string | null {
		if (!r.folder) return null;
		const c = dirColours(palette, tree?.hues.get(r.path) ?? -1, r.layoutDepth);
		return c.coloured ? css(c.edge) : null;
	}
</script>

<aside class="file-tree" class:expanded>
	<div class="head">
		<IconButton icon="sidebar" label="File tree, Cmd or Ctrl and B" pressed={expanded} onclick={() => ontoggle?.()} />
		{#if expanded}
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
		{/if}
	</div>
	{#if expanded}
		<div class="rows" role="tree" aria-label="Files">
			{#each rows as r (r.path)}
				<TreeRow
					label={r.name}
					depth={r.depth}
					open={r.folder ? r.open : null}
					ink={ink(r)}
					faint={r.stub}
					action={r.folder ? { icon: 'subtree', label: `Draw ${r.name} as the root` } : undefined}
					onclick={() => onfly?.(r.path, r.folder)}
					ontoggle={() => toggle(r.path)}
					onaction={() => onroot?.(r.path)}
				/>
			{/each}
		</div>
	{/if}
</aside>

<style>
	.file-tree {
		display: flex;
		flex-direction: column;
		width: var(--w-rail);
		min-height: 0;
		background: var(--bg-panel);
		border-right: var(--sep-w) solid var(--border);
		user-select: none;
	}
	.file-tree.expanded {
		width: var(--w-menu-m);
	}
	.head {
		display: flex;
		align-items: flex-start;
		border-bottom: var(--sep-w) solid var(--border);
	}
	.file-tree:not(.expanded) .head {
		border-bottom: none;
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
