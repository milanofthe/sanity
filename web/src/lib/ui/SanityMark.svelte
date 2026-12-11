<script lang="ts">
	let { height = 16 }: { height?: number } = $props();
</script>

<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1208 487" height={height} width={(height * 1208) / 487} role="img" aria-label="sanity">
<clipPath id="sanity-mark-cut"><rect x="0" y="95" width="1208" height="392"/></clipPath>
<g fill="none" stroke="currentColor" stroke-width="58" stroke-linecap="butt" stroke-linejoin="miter">
  <path d="M1208 29L99 29A58 58 0 0 0 41 87L41 131.33A28 28 0 0 0 51.77 153.41L162.23 239.59A28 28 0 0 1 173 261.67L173 308.5A60.5 60.5 0 0 1 112.5 369L0 369"/>
  <path d="M301 172L301 148A24 24 0 0 1 325 124L358.5 124A57.5 57.5 0 0 1 416 181.5L416 369"/>
  <path d="M416 236L348 236A52 52 0 0 0 296 288L296 288A52 52 0 0 0 348 340L416 340"/>
  <path d="M535 95L535 369"/>
  <path d="M535 211L535 167.5A43.5 43.5 0 0 1 578.5 124L595.5 124A60.5 60.5 0 0 1 656 184.5L656 369"/>
  <path d="M786 95L786 369"/>
  <path d="M920 0L920 369"/>
  <g clip-path="url(#sanity-mark-cut)">
    <path d="M1192.14 37L1103.67 404.39A70 70 0 0 1 1035.61 458L0 458"/>
    <path d="M1028.86 37L1115.56 355"/>
  </g>
</g>
</svg>

<style>
	svg {
		display: block;
		flex: none;
		color: var(--accent);
	}
</style>
