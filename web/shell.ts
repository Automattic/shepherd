// The static markup of the dashboard. The client renders it into the mount element
// (see `mount` and `header` in src/embed.ts), so a host page needs only that element.
// web/app.ts finds these elements by ID, inside the mount element.

import { DEFAULT_MOUNT, type ShepherdEmbedOptions } from '../src/embed.ts';

const BRAND = `
		<div class="sh-brand">
			<span class="sh-brand-mark"><i class="fa-solid fa-code-pull-request"></i></span>
			<div>
				<h1>Shepherd</h1>
				<p class="sh-brand-sub" id="brand-sub">Open pull requests across the team</p>
			</div>
		</div>`;

function shellHtml(header: boolean): string {
	return `
	<header class="sh-topbar">${header ? BRAND : ''}
		<div class="sh-topbar-start" id="topbar-start" hidden></div>
		<div class="sh-controls" id="controls">
			<div class="sh-view-note" id="view-note" hidden></div>
			<div class="sh-rate" id="rate" title="github.com GraphQL budget"></div>
			<div class="sh-seg" id="interval" role="radiogroup" aria-label="Refresh interval"></div>
			<button class="sh-icon-btn" id="refresh" title="Refresh now (R)" aria-label="Refresh now"><i class="fa-solid fa-rotate"></i></button>
			<button class="sh-icon-btn" id="theme" title="Toggle light and dark" aria-label="Toggle theme"><i class="fa-solid fa-moon"></i></button>
			<button class="sh-icon-btn" id="settings-btn" title="Settings" aria-label="Settings" hidden><i class="fa-solid fa-gear"></i></button>
		</div>
		<div class="sh-tickbar"><span id="tick"></span></div>
	</header>

	<div class="sh-gate" id="gate" hidden></div>

	<main id="main">
		<div class="sh-banner" id="banner" hidden></div>

		<section class="sh-tiles" id="tiles" aria-label="Summary"></section>

		<details class="sh-shipped" id="shipped" hidden>
			<summary title="Pull requests that the team merged · Click to show or hide the list"><i class="fa-solid fa-code-merge"></i> Shipped <span class="sh-shipped-count" id="shipped-count"></span></summary>
			<div class="sh-shipped-body">
				<div class="sh-shipped-controls">
					<div class="sh-seg" id="shipped-range" role="radiogroup" aria-label="Merged in"></div>
					<span id="shipped-filter"></span>
				</div>
				<p class="sh-shipped-people" id="shipped-people"></p>
				<ul class="sh-shipped-list" id="shipped-list"></ul>
			</div>
		</details>

		<section class="sh-filters" id="filters">
			<!-- The search sits at the end of the people row, so the chip row below has room to stay on one line. -->
			<div class="sh-filter-top">
				<div class="sh-people" id="people" aria-label="People"></div>
				<label class="sh-search" title="Filter by title, branch, repo, number, author or ticket (/)">
					<i class="fa-solid fa-magnifying-glass"></i>
					<input id="q" type="search" aria-label="Filter pull requests" placeholder="Filter by title, branch, ticket" autocomplete="off">
				</label>
			</div>
			<div class="sh-filter-row">
				<div class="sh-repos" id="repos"></div>
				<div class="sh-repos" id="approvals" aria-label="Approval filters"></div>
				<div class="sh-toggles" id="toggles"></div>
				<div class="sh-seg" id="sort" role="radiogroup" aria-label="Sort order"></div>
				<!-- Narrow screens only: the chip groups above collapse behind this button. -->
				<button class="sh-filters-btn" id="filters-btn" type="button" title="Show or hide the filters" aria-expanded="false" aria-controls="people repos approvals toggles sort">
					<i class="fa-solid fa-sliders"></i>Filters<span class="sh-count" id="filters-count" hidden></span>
				</button>
			</div>
		</section>

		<section class="sh-board" aria-label="Pull requests">
			<div class="sh-grid-head" role="row">
				<div title="State, title, repo, number, author, push policy, tickets and related pull requests · Click the state icon to copy the URL">Pull request</div>
				<div title="Requested reviewers and teams, you when it is waiting on you, and the author when changes were requested"><i class="fa-regular fa-hourglass-half"></i> Waiting on</div>
				<div title="Who approved and who requested changes"><i class="fa-regular fa-circle-check"></i> Approvals</div>
				<div title="Unresolved threads from the review bot · Click the count to list them"><i class="fa-solid fa-robot"></i> <span id="ai-review-label">AI review</span></div>
				<div title="Everyone but the author who commented, reviewed or committed, most recently active first"><i class="fa-solid fa-comments"></i> Participants</div>
				<div title="Draft, merged or closed, then checks, base age, merge conflicts, a thumbs-up when approved, and lines added and removed"><i class="fa-solid fa-signal"></i> Status</div>
				<div title="When the pull request last changed · Hover a row for its refresh button"><i class="fa-regular fa-clock"></i> Updated</div>
			</div>
			<div id="groups"></div>
			<div class="sh-empty" id="empty" hidden></div>
		</section>
	</main>

	<div class="sh-popover" id="popover" hidden></div>
`;
}

/**
 * Finds the mount element and renders the dashboard markup into it. It replaces the content of
 * the element. Throws when the element does not exist.
 */
export function mountShell(opts: ShepherdEmbedOptions): HTMLElement {
	const mount = opts.mount ?? DEFAULT_MOUNT;
	const root = typeof mount === 'string' ? document.querySelector(mount) : mount;
	if (!(root instanceof HTMLElement)) throw new Error(`Shepherd: no mount element for ${String(mount)}`);
	const header = opts.header !== false;
	root.classList.add('shepherd');
	root.classList.toggle('sh-no-header', !header);
	root.innerHTML = shellHtml(header);
	// The host sets the theme, so the client's theme button would fight it.
	if (opts.theme === 'host') root.querySelector<HTMLElement>('#theme')!.hidden = true;
	if (opts.topbarStart !== undefined) {
		root.classList.add('sh-has-topbar-start');
		fill(root.querySelector<HTMLElement>('#topbar-start')!, opts.topbarStart);
	}
	if (opts.gate !== undefined) {
		// Only the gate and the host's topbar content work. The client loads nothing (see boot() in web/app.ts).
		root.classList.add('sh-gated');
		for (const id of ['#controls', '#main']) {
			const el = root.querySelector<HTMLElement>(id)!;
			el.hidden = true;
			el.inert = true;
		}
		fill(root.querySelector<HTMLElement>('#gate')!, opts.gate);
	}
	return root;
}

/** Shows an element with the host's content: an HTML string, or the host's element itself. */
function fill(el: HTMLElement, content: string | Element): void {
	if (typeof content === 'string') el.innerHTML = content;
	else el.replaceChildren(content);
	el.hidden = false;
}
