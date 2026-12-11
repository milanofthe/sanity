<script lang="ts">
	import type { Snippet } from 'svelte';
	import { dismiss } from './dismiss';

	let {
		x = 0,
		y = 0,
		open = false,
		onclose,
		children
	}: {
		x?: number;
		y?: number;
		open?: boolean;
		onclose?: () => void;
		children: Snippet;
	} = $props();

	let sheet: HTMLDivElement | undefined = $state();
	let pos = $state({ left: 0, top: 0 });

	$effect(() => {
		if (!open || !sheet) return;
		const r = sheet.getBoundingClientRect();
		pos = {
			left: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)),
			top: Math.max(4, Math.min(y, window.innerHeight - r.height - 4))
		};
	});
</script>

{#if open}
	<div
		class="ctx"
		bind:this={sheet}
		{@attach onclose && dismiss(onclose)}
		style:left={`${pos.left}px`}
		style:top={`${pos.top}px`}
		role="menu"
		tabindex="-1"
	>
		{@render children()}
	</div>
{/if}

<style>
	.ctx {
		animation: sheet-in var(--dur-2) ease-out;
		position: fixed;
		z-index: var(--z-tooltip);
		min-width: var(--w-menu-s);
		background: var(--bg-panel);
		border: var(--sep-w) solid var(--border-strong);
		border-radius: var(--radius);
		box-shadow: var(--shadow-sheet);
		padding: var(--sp-1) 0;
	}
</style>
