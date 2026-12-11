<script lang="ts">
	import { onMount } from 'svelte';
	import { CanvasApp, type CanvasStats, type LaidOutTree } from '$lib/canvas/app';

	let { app = $bindable(), onstats, onhover, onopenfile, oncontextmenu, oncontext, onlayout }: {
		app?: CanvasApp;
		onstats?: (s: CanvasStats) => void;
		oncontext?: (lost: boolean) => void;
		onhover?: (path: string | null) => void;
		onopenfile?: (path: string) => void;
		oncontextmenu?: (at: { x: number; y: number; path: string | null }) => void;
		onlayout?: (tree: LaidOutTree) => void;
	} = $props();

	let canvas: HTMLCanvasElement;

	onMount(() => {
		const instance = new CanvasApp(canvas);
		if (onstats) instance.onStats = onstats;
		if (onhover) instance.onHover = onhover;
		if (onopenfile) instance.onOpenFile = onopenfile;
		if (oncontextmenu) instance.onContextMenu = oncontextmenu;
		if (oncontext) instance.onContext = oncontext;
		if (onlayout) instance.onLayout = onlayout;
		app = instance;
		return () => instance.destroy();
	});
</script>

<div class="stage">
	<canvas bind:this={canvas}></canvas>
</div>

<style>
	.stage {
		position: relative;
		overflow: hidden;
		background: var(--canvas-bg);
	}
	canvas {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		display: block;
		cursor: grab;
		touch-action: none;
		z-index: var(--z-canvas);
	}
	canvas:active {
		cursor: grabbing;
	}
</style>
