<script lang="ts">
	import Icon, { type IconName } from './Icon.svelte';

	let {
		label,
		depth,
		open = null,
		swatch = null,
		faint = false,
		action,
		onclick,
		ontoggle,
		onaction
	}: {
		label: string;
		depth: number;
		open?: boolean | null;
		swatch?: string | null;
		faint?: boolean;
		action?: { icon: IconName; label: string };
		onclick?: () => void;
		ontoggle?: () => void;
		onaction?: () => void;
	} = $props();

	function onkeydown(e: KeyboardEvent) {
		const row = e.currentTarget as HTMLElement;
		if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
			const next = e.key === 'ArrowUp' ? row.previousElementSibling : row.nextElementSibling;
			next?.querySelector<HTMLElement>('.name')?.focus();
		} else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
			if (open === (e.key === 'ArrowLeft')) ontoggle?.();
		} else return;
		e.preventDefault();
		e.stopPropagation();
	}
</script>

<div
	class="tree-row"
	role="treeitem"
	tabindex="-1"
	aria-level={depth + 1}
	aria-expanded={open ?? undefined}
	aria-selected="false"
	style:--depth={depth}
	{onkeydown}
>
	{#if open === null}
		<span class="fold"></span>
	{:else}
		<button class="fold" tabindex="-1" aria-label={open ? 'Fold' : 'Unfold'} onclick={() => ontoggle?.()}>
			<Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
		</button>
		<span class="swatch" style:--swatch={swatch}></span>
	{/if}
	<button class="name" class:faint title={label} onclick={() => onclick?.()}>{label}</button>
	{#if action}
		<button class="action" aria-label={action.label} title={action.label} onclick={() => onaction?.()}>
			<Icon name={action.icon} size={12} />
		</button>
	{/if}
</div>

<style>
	.tree-row {
		display: flex;
		align-items: center;
		gap: var(--sp-1);
		height: var(--h-row);
		padding: 0 var(--sp-2) 0 calc(var(--sp-1) + var(--depth) * var(--sp-3));
		color: var(--text-dim);
		font-family: var(--font-mono);
		font-size: var(--fs-xs);
	}
	.tree-row:hover {
		background: var(--bg-hover);
		color: var(--text);
	}
	.fold {
		display: flex;
		align-items: center;
		justify-content: center;
		width: var(--h-mark);
		flex: none;
		color: var(--text-faint);
	}
	.swatch {
		width: var(--sp-2);
		height: var(--sp-2);
		flex: none;
		background: var(--swatch, var(--border-strong));
	}
	.name {
		flex: 1;
		min-width: 0;
		height: 100%;
		text-align: left;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.name.faint {
		color: var(--text-faint);
	}
	.action {
		display: flex;
		align-items: center;
		height: 100%;
		padding: 0 var(--sp-1);
		color: var(--text-faint);
		opacity: 0;
	}
	.tree-row:hover .action,
	.action:focus-visible {
		opacity: 1;
	}
	.action:hover {
		color: var(--text);
	}
</style>
