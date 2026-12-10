<script lang="ts">
	import type { Snippet } from 'svelte';

	let {
		on = false,
		label,
		title,
		onclick,
		children
	}: {
		on?: boolean;
		label?: string;
		title?: string;
		onclick?: () => void;
		children: Snippet;
	} = $props();
</script>

<button
	class="trigger"
	class:on
	aria-label={label}
	{title}
	onclick={() => onclick?.()}
>
	{@render children()}
</button>

<style>
	.trigger {
		font-family: var(--font-ui);
		font-size: var(--fs-s);
		font-weight: 500;
		display: inline-flex;
		align-items: center;
		gap: var(--sp-1);
		height: 100%;
		padding: 0 var(--sp-3);
		border: none;
		color: var(--text-dim);
		white-space: nowrap;
	}
	.trigger:hover,
	.trigger.on {
		background: var(--bg-hover);
		color: var(--text);
	}
	.trigger:focus-visible {
		outline: var(--sep-w) solid var(--accent);
		outline-offset: calc(-1 * var(--sep-w));
	}
</style>
