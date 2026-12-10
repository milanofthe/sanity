<script lang="ts">
	import type { Snippet } from 'svelte';
	import { slide } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import Icon, { type IconName } from './Icon.svelte';
	import { motionMs } from '$lib/theme';

	let {
		label,
		level,
		last = false,
		open = null,
		ink = null,
		faint = false,
		action,
		onclick,
		ontoggle,
		onaction,
		children
	}: {
		label: string;
		level: number;
		last?: boolean;
		open?: boolean | null;
		ink?: string | null;
		faint?: boolean;
		action?: { icon: IconName; label: string };
		onclick?: () => void;
		ontoggle?: () => void;
		onaction?: () => void;
		children?: Snippet;
	} = $props();

	function onkeydown(e: KeyboardEvent) {
		const item = e.currentTarget as HTMLElement;
		if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
			const names = [...(item.closest('[role=tree]')?.querySelectorAll<HTMLElement>('.name') ?? [])];
			const at = names.indexOf(item.querySelector<HTMLElement>('.name')!);
			names[at + (e.key === 'ArrowUp' ? -1 : 1)]?.focus();
		} else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
			if (open === (e.key === 'ArrowLeft')) ontoggle?.();
		} else return;
		e.preventDefault();
		e.stopPropagation();
	}
</script>

<div
	class="tree-item"
	class:top={level === 1}
	class:last
	class:leaf={open === null}
	role="treeitem"
	tabindex="-1"
	aria-level={level}
	aria-expanded={open ?? undefined}
	aria-selected="false"
	{onkeydown}
>
	<div class="tree-row">
		{#if open === null}
			<span class="fold"></span>
		{:else}
			<button class="fold" class:open tabindex="-1" aria-label={open ? 'Fold' : 'Unfold'} onclick={() => ontoggle?.()}>
				<Icon name="chevron-right" size={12} />
			</button>
		{/if}
		<button class="name" class:faint style:--ink={ink} title={label} onclick={() => onclick?.()}>{label}</button>
		{#if action}
			<button class="action" aria-label={action.label} title={action.label} onclick={() => onaction?.()}>
				<Icon name={action.icon} size={12} />
			</button>
		{/if}
	</div>
	{#if open && children}
		<div
			class="group"
			role="group"
			style:--tree-line={ink}
			transition:slide={{ duration: motionMs('--dur-2'), easing: cubicOut }}
		>
			{@render children()}
		</div>
	{/if}
</div>

<style>
	.tree-item {
		position: relative;
		outline: none;
	}
	.tree-item:not(.top)::before,
	.tree-item:not(.top)::after {
		content: '';
		position: absolute;
		left: calc(var(--sp-1) + var(--h-mark) / 2 - var(--tree-indent));
		pointer-events: none;
	}
	.tree-item:not(.top)::before {
		top: 0;
		bottom: 0;
		border-left: var(--sep-w) solid var(--tree-line, var(--tree-guide));
	}
	.tree-item.last::before {
		bottom: auto;
		height: calc(var(--h-row) / 2);
	}
	.tree-item:not(.top)::after {
		top: calc(var(--h-row) / 2);
		width: calc(var(--tree-indent) - var(--h-mark) / 2);
		border-top: var(--sep-w) solid var(--tree-line, var(--tree-guide));
	}
	.tree-item.leaf:not(.top)::after {
		width: calc(var(--tree-indent) + var(--h-mark) / 2);
	}
	.group {
		padding-left: var(--tree-indent);
	}
	.tree-row {
		display: flex;
		align-items: center;
		gap: var(--sp-1);
		height: var(--h-row);
		padding: 0 var(--sp-1);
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
		height: var(--h-mark);
		flex: none;
		color: var(--text-faint);
		transition: transform var(--dur-2) ease-out;
	}
	.fold.open {
		transform: rotate(90deg);
	}
	.fold:hover {
		color: var(--text);
	}
	.name {
		flex: 1;
		min-width: 0;
		height: 100%;
		padding: 0 var(--sp-1);
		text-align: left;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--ink, inherit);
	}
	.name:focus-visible {
		outline: var(--sep-w) solid var(--accent);
		outline-offset: calc(-1 * var(--sep-w));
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
