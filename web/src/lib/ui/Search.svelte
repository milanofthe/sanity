<script lang="ts">
	import Icon from '$lib/ui/Icon.svelte';

	let {
		value = '',
		count = 0,
		note = '',
		at = 0,
		placeholder = 'Search files',
		oninput,
		onnext,
		onprev,
		onclear
	}: {
		value?: string;
		count?: number;
		note?: string;
		at?: number;
		placeholder?: string;
		oninput?: (value: string) => void;
		onnext?: () => void;
		onprev?: () => void;
		onclear?: () => void;
	} = $props();

	let el: HTMLInputElement | null = null;

	export function focus() {
		el?.focus();
		el?.select();
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.key === 'Enter') {
			e.preventDefault();
			if (e.shiftKey) onprev?.();
			else onnext?.();
			return;
		}
		if (e.key === 'Escape') {
			e.preventDefault();
			if (value) onclear?.();
			else el?.blur();
		}
	}
</script>

<div class="field" class:empty={!value}>
	<span class="glyph"><Icon name="search" /></span>
	<input
		bind:this={el}
		type="text"
		spellcheck="false"
		autocomplete="off"
		{placeholder}
		{value}
		{onkeydown}
		oninput={(e) => oninput?.(e.currentTarget.value)}
	/>
	{#if value}
		<span
			class="count"
			title={note
				? `${note}. Enter for the next, shift and Enter for the previous`
				: 'Enter for the next match, shift and Enter for the previous'}
		>
			{count === 0 ? 'none' : `${at || 1}/${count}`}
		</span>
	{/if}
</div>

<style>
	.field {
		display: flex;
		align-items: center;
		gap: var(--sp-2);
		align-self: center;
		height: var(--h-field);
		padding: 0 var(--sp-2);
		border: var(--sep-w) solid var(--border);
		border-radius: var(--radius);
		background: var(--bg);
		color: var(--text-dim);
	}
	.field:focus-within {
		border-color: var(--accent);
		color: var(--text);
	}
	.glyph {
		display: flex;
		color: var(--text-faint);
	}
	input {
		font-family: var(--font-ui);
		font-size: var(--fs-s);
		height: 100%;
		line-height: 1;
		width: 26ch;
		padding: 0;
		border: 0;
		background: none;
		color: var(--text);
	}
	input::placeholder {
		color: var(--text-faint);
	}
	input:focus {
		outline: none;
	}
	.count {
		font-family: var(--font-mono);
		font-size: var(--fs-xs);
		color: var(--text-faint);
		white-space: nowrap;
	}
</style>
