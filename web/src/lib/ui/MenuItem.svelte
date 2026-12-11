<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from './Icon.svelte';
	import type { IconName } from './Icon.svelte';

	let {
		label = '',
		hint = '',
		checked = false,
		disabled = false,
		tall = false,
		icon,
		onclick,
		children
	}: {
		label?: string;
		hint?: string;
		checked?: boolean;
		disabled?: boolean;
		tall?: boolean;
		icon?: IconName;
		onclick?: () => void;
		children?: Snippet;
	} = $props();
</script>

<button class="item" class:checked class:tall {disabled} {onclick}>
	<span class="mark">
		{#if checked}<Icon name="check" size={11} width={2} />{:else if icon}<Icon
				name={icon}
				size={12}
			/>{/if}
	</span>
	<span class="label">
		{#if children}{@render children()}{:else}{label}{/if}
	</span>
	{#if hint}<span class="hint">{hint}</span>{/if}
</button>

<style>
	.item {
		display: flex;
		align-items: center;
		gap: var(--sp-2);
		width: 100%;
		min-height: var(--h-row);
		padding: 0 var(--sp-3);
		border: none;
		color: var(--text-dim);
		font-family: var(--font-ui);
		font-size: var(--fs-s);
		font-weight: 500;
		line-height: 1;
		text-align: left;
	}
	.item.tall {
		min-height: 0;
		padding-top: var(--sp-1);
		padding-bottom: var(--sp-1);
	}
	.item.tall.checked {
		background: var(--bg-active);
	}
	.item:hover:not(:disabled) {
		background: var(--bg-hover);
		color: var(--text);
	}
	.item:disabled {
		opacity: 0.45;
		cursor: default;
	}
	.mark {
		width: var(--h-mark);
		flex: none;
		display: flex;
		align-items: center;
		justify-content: center;
		color: var(--accent);
	}
	.item:not(.checked) .mark {
		color: var(--text-faint);
	}
	.label {
		display: flex;
		align-items: center;
		gap: var(--sp-2);
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.checked .label {
		color: var(--text);
	}
	.hint {
		font-family: var(--font-mono);
		font-size: var(--fs-xs);
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
		flex: none;
	}
</style>
