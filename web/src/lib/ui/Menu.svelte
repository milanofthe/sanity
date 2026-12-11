<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from './Icon.svelte';
	import { dismiss } from './dismiss';
	import TextButton from './TextButton.svelte';

	let {
		open = false,
		label,
		width = 'var(--w-menu-m)',
		full = false,
		ontoggle,
		onclose,
		children
	}: {
		open?: boolean;
		label: string;
		width?: string;
		full?: boolean;
		ontoggle?: () => void;
		onclose?: () => void;
		children: Snippet;
	} = $props();
</script>

<div class="menu" {@attach open && onclose && dismiss(onclose)}>
	<TextButton on={open} onclick={() => ontoggle?.()}>
		{label}
		<span class="caret" class:up={open}><Icon name="chevron-down" size={13} /></span>
	</TextButton>
	{#if open}
		<div class="sheet" class:full style:width={full ? null : width}>
			{@render children()}
		</div>
	{/if}
</div>

<style>
	.menu {
		position: relative;
	}
	.caret {
		display: flex;
		opacity: 0.65;
		transition: transform var(--dur-2) ease-out;
	}
	.caret.up {
		transform: rotate(180deg);
		opacity: 1;
	}
	.sheet {
		animation: sheet-in var(--dur-2) ease-out;
		position: absolute;
		top: 100%;
		left: 0;
		z-index: var(--z-menu);
		background: var(--bg-panel);
		border: var(--sep-w) solid var(--border-strong);
		border-radius: var(--radius);
		box-shadow: var(--shadow-sheet);
		padding: var(--sp-2) 0;
		max-height: 70vh;
		overflow-y: auto;
	}
	.sheet.full {
		position: fixed;
		top: var(--toolbar-h);
		left: 0;
		right: 0;
		max-height: calc(100vh - var(--toolbar-h) - var(--statusbar-h));
		border-left: none;
		border-right: none;
	}
</style>
