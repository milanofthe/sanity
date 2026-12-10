<script lang="ts">
	import Icon, { type IconName } from './Icon.svelte';

	let {
		icon,
		label,
		pressed = false,
		onclick
	}: {
		icon: IconName;
		label: string;
		pressed?: boolean;
		onclick?: () => void;
	} = $props();
</script>

<button class="icon-button" class:on={pressed} aria-label={label} aria-pressed={pressed} title={label} {onclick}>
	<Icon name={icon} size={14} />
</button>

<style>
	.icon-button {
		display: inline-flex;
		align-items: center;
		height: 100%;
		padding: 0 var(--sp-3);
		color: var(--text-dim);
	}
	.icon-button:hover,
	.icon-button.on {
		background: var(--bg-hover);
		color: var(--text);
	}
</style>
