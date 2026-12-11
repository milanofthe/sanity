<script lang="ts">
	import Segmented from '$lib/ui/Segmented.svelte';
	import Switch from '$lib/ui/Switch.svelte';
	import { familyOf } from '$lib/canvas/language';
	import { dataColour } from '$lib/theme';
	import { project, VIEW_MODES, type ViewMode } from '$lib/state/project.svelte';
	import { ui } from '$lib/state/ui.svelte';

	const n = (v: number) => v.toLocaleString('en-US');

	let { onignored }: { onignored?: (on: boolean) => void } = $props();

	const groupMode = (rows: { mode: ViewMode }[]): ViewMode | '' => {
		if (rows.length === 0) return '';
		const first = rows[0].mode;
		return rows.every((r) => r.mode === first) ? first : '';
	};
	const share = (lines: number) =>
		project.totalLines > 0 ? lines / project.totalLines : 0;

	const familyColour = (lang: number | undefined) => {
		const family = familyOf(lang ?? 0);
		return family >= 0 && (lang ?? 0) > 0
			? dataColour(family)
			: 'var(--reduced-ink)';
	};
</script>

<div class="picker">
	{#if project.groups.length === 0}
		<p class="empty">No project open.</p>
	{:else}
		<div class="head">
			<span class="col-name">Type</span>
			<span class="col-num">Files</span>
			<span class="col-num">Lines</span>
			<span class="col-mode"></span>
		</div>

		{#each project.groups as g (g.id)}
			<div
				class="row"
				class:tinted={ui.tintLanguages}
				style:--share={`${(share(g.lines) * 100).toFixed(1)}%`}
				style:--family={familyColour(g.lang)}
			>
				<span class="col-name">
					<span class="name">{g.id}</span>
					{#if g.id === 'other'}
						<span class="why">under 0.5%</span>
					{/if}
				</span>
				<span class="col-num">{n(g.files)}</span>
				<span class="col-num">{n(g.lines)}</span>
				<span class="col-mode">
					<Segmented
						options={VIEW_MODES}
						value={g.mode}
						onchange={(m: ViewMode) => project.setMode(g.id, m)}
					/>
				</span>
			</div>
		{/each}

		<div class="foot">
			<span class="summary">
				drawing <b>{n(project.shownLines)}</b> of {n(project.totalLines)} lines
			</span>
			<span class="col-mode">
				<Segmented
					options={VIEW_MODES}
					value={groupMode(project.groups)}
					onchange={(m: ViewMode) => project.setAll(m)}
				/>
			</span>
		</div>

		{#if project.ignoredTotal > 0 || project.includeIgnored}
			<div class="options">
				<Switch
					checked={project.includeIgnored}
					disabled={project.demo || project.synthetic}
					label="Show the {n(project.ignoredTotal)} files git ignores"
					onchange={(on: boolean) => onignored?.(on)}
				/>
				{#if project.includeIgnored}
					<span class="why">
						as placeholders, their contents are not read{project.ignoredShown <
						project.ignoredTotal
							? `, first ${n(project.ignoredShown)} of them`
							: ''}
					</span>
				{/if}
			</div>
		{/if}
	{/if}
</div>

<style>
	.picker {
		font-family: var(--font-ui);
		font-size: var(--fs-s);
		font-weight: 500;
	}
	.empty {
		color: var(--text-faint);
		padding: var(--sp-2) var(--sp-2);
		margin: 0;
	}
	.options {
		border-top: var(--sep-w) solid var(--border);
		padding: var(--sp-1) 0;
		color: var(--text-dim);
	}
	.options :global(.switch) {
		min-height: var(--h-row);
		padding: 0 var(--sp-3);
	}
	.options .why {
		display: block;
		padding: 0 var(--sp-3) var(--sp-1);
		white-space: normal;
		font-size: var(--fs-xs);
	}
	.head,
	.row,
	.foot {
		display: grid;
		grid-template-columns: minmax(0, 1fr) var(--w-count) var(--w-lines) var(--w-mode);
		align-items: center;
		gap: var(--sp-2);
		min-height: var(--h-row);
		padding: 0 var(--sp-3);
	}
	.picker {
		--w-count: calc(5 * var(--sp-3));
		--w-lines: calc(6 * var(--sp-3));
	}
	.head > span,
	.foot > .summary {
		font-family: inherit;
		font-size: inherit;
		font-weight: inherit;
		letter-spacing: inherit;
		color: inherit;
	}
	.head {
		font-family: var(--font-ui);
		font-size: var(--fs-xxs);
		font-weight: 600;
		letter-spacing: var(--track-caps);
		text-transform: uppercase;
		color: var(--text-faint);
		border-bottom: var(--sep-w) solid var(--border);
		padding-bottom: var(--sp-1);
	}
	.col-name {
		display: flex;
		align-items: center;
		gap: var(--sp-2);
		min-width: 0;
	}
	.name {
		font-family: var(--font-mono);
		font-size: var(--fs-s);
		color: var(--text);
	}
	.col-name {
		position: relative;
	}
	.row .col-name::before {
		content: '';
		position: absolute;
		inset: var(--sp-0) auto var(--sp-0) calc(-1 * var(--sp-1));
		width: var(--share);
		min-width: var(--sp-2);
		max-width: calc(100% + 2 * var(--sp-1));
		background: var(--bg-active);
		z-index: 0;
	}
	.row.tinted .col-name::before {
		background: var(--family);
		opacity: 0.4;
	}
	.col-name > * {
		position: relative;
		z-index: 1;
	}
	.row:hover {
		background: var(--bg-hover);
	}
	.why {
		font-family: var(--font-ui);
		font-size: var(--fs-xxs);
		color: var(--text-faint);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.col-num {
		text-align: right;
		font-family: var(--font-mono);
		font-size: var(--fs-xs);
		color: var(--text-dim);
		font-variant-numeric: tabular-nums;
	}
	.foot {
		border-top: var(--sep-w) solid var(--border);
		margin-top: var(--sp-2);
		padding: var(--sp-2) var(--sp-3);
		color: var(--text-dim);
		font-size: var(--fs-xs);
	}
	.summary {
		grid-column: 1 / 4;
		white-space: nowrap;
		font-size: var(--fs-xs);
		color: var(--text-dim);
	}
	.foot b {
		color: var(--text);
	}
	.col-mode {
		display: flex;
		justify-content: flex-end;
	}

</style>
