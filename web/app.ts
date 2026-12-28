// Shepherd PR dashboard — client.
// Every row owns its own fetch lifecycle (queue slot, AbortController, timers),
// so rows refresh independently and update in place.

import type {
	LastActivity,
	PaneLink,
	PaneMatchPr,
	PaneSignal,
	BotFinding,
	DetailResponse,
	FollowUp,
	FollowUpsResponse,
	LightPr,
	ListResponse,
	MergedPr,
	MergedResponse,
	PrDetail,
	PublicConfig,
	RateLimit,
	Severity,
	TeamMember,
} from '../src/types.ts';
import { apiVersionProblem } from '../src/api-version.ts';
import { baseAgeHours, baseTooOld } from '../src/base-age.ts';
import { resolveFeatures, type Features } from '../src/features.ts';
import { FOLLOWUPS_MAX_PRS, liveFollowUps, needingFollowUp } from '../src/followups.ts';
import { countByAuthor, isMergedRange, MERGED_RANGE_LABELS, MERGED_RANGES, mergedInRange, type MergedRange, withoutApproval } from '../src/merged.ts';
import { apiHeaders, apiUrl, pageToken, readEmbedOptions, sendsToken } from '../src/embed.ts';
import { PUSH_POLICY_LABELS, resolvePushPolicy } from '../src/push-policy.ts';
import { hasBlockers } from '../src/ready.ts';
import { createSettingsPanel } from './settings.ts';
import { linearKeyRegExp } from '../src/linear.ts';
import { findListed, parseRepoKey, reconcileRepoFilter, repoChipLabels, repoKey, unknownSelectedRepos, unlistedRepos, type RepoId } from '../src/repo-chips.ts';
import { reviewBot } from '../src/review-bot.ts';
import { rowMaxAge } from '../src/row-refresh.ts';
import { mountShell } from './shell.ts';
import { awaitsReply, changesRequestedPending, isTurnOf, WAIT_REASON_TEXT, waitReasons, type WaitReason } from '../src/waiting.ts';

// ---------------------------------------------------------------------------
// Types

type CellName = 'pr' | 'wait' | 'appr' | 'bot' | 'ppl' | 'status' | 'upd';
type TileId = 'me' | 'approved' | 'changes' | 'bot';
type Theme = 'light' | 'dark';
/** `review` is the band order; `newest` sorts groups by their newest update. */
type SortOrder = 'review' | 'newest';

interface Row {
	key: string;
	light: LightPr;
	detail: PrDetail | null;
	el: { root: HTMLDivElement } & Record<CellName, HTMLElement>;
	/** Last HTML written to each cell, to skip no-op updates. */
	html: Partial<Record<CellName, string>>;
	fetching: boolean;
	queued: boolean;
	force: boolean;
	lastFetch: number;
	/** When the last `/api/pr` call for this row started, also a call that failed. */
	lastTry: number;
	/** List refreshes in a row that did not return this PR. */
	missing: number;
	error: string | null;
	gone: boolean;
	/** Still on screen while it animates out after `gone`. */
	leavingVisible: boolean;
	groupKey: string | null;
	depth: number;
	parentKey: string | null;
}

interface Group {
	key: string;
	members: Row[];
	you: boolean;
	/** Every open PR in the group (the whole stack) is approved. */
	approved: boolean;
	/** A stack where some, but not all, open PRs are approved. */
	partial: boolean;
	/** Approved, but a PR in the group has merge conflicts or failed checks. */
	blocked: boolean;
	updated: number;
}

interface Settings {
	interval: number;
	theme: Theme | null;
	/** Null until boot defaults it to `[cfg.me]`. */
	reviewers: string[] | null;
	/** Show only PRs written by these team member ids. */
	people: string[];
	/** Show only PRs waiting on these team member ids (see src/waiting.ts). */
	waitingOn: string[];
	repos: string[];
	/** Select the label search of one repo instead of the regular repo buttons. */
	labelRepo: string | null;
	drafts: boolean;
	dormant: boolean;
	/** Filter like the repo chips: when either is set, show only groups of the selected kinds. */
	onlyApproved: boolean;
	onlyPartial: boolean;
	tile: TileId | null;
	q: string;
	/** The range shown in the Shipped section, and whether that section is open. */
	mergedRange: MergedRange;
	shippedOpen: boolean;
	/** Show only the merged PRs that left follow-ups. */
	shippedNeedsFollowUp: boolean;
	/** Show only the merged PRs that no person other than the author approved. */
	shippedNoApproval: boolean;
	sort: SortOrder;
}

interface Tile {
	id: TileId | null;
	cls: string;
	icon: string;
	label: string;
	title: string;
	value: number;
	note?: string;
}

// ---------------------------------------------------------------------------
// DOM and narrowing helpers

/** Finds an element inside the mount element, so an ID on the host page does not match. */
function $<T extends Element = HTMLElement>(sel: string, root: ParentNode = ROOT): T {
	const el = root.querySelector<T>(sel);
	if (!el) throw new Error(`Missing element: ${sel}`);
	return el;
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function errorName(e: unknown): unknown {
	return isRecord(e) ? e.name : undefined;
}

function errorMessage(e: unknown): string {
	return isRecord(e) && typeof e.message === 'string' ? e.message : String(e);
}

/** The `error` field of an `ErrorResponse`, or '' when the body has none. */
function responseError(body: unknown): string {
	return isRecord(body) && typeof body.error === 'string' ? body.error : '';
}

// The server is ours, so these check only the top-level shape before trusting the rest.
function isPublicConfig(v: unknown): v is PublicConfig {
	return (
		isRecord(v) &&
		typeof v.apiVersion === 'number' &&
		typeof v.me === 'string' &&
		Array.isArray(v.team) &&
		Array.isArray(v.repos) &&
		isRecord(v.hosts) &&
		(v.linear === null || isRecord(v.linear)) &&
		typeof v.aiReviewLabel === 'string' &&
		(v.mode === 'personal' || v.mode === 'team' || v.mode === 'member')
	);
}

function isListResponse(v: unknown): v is ListResponse {
	return isRecord(v) && Array.isArray(v.prs);
}

function isMergedResponse(v: unknown): v is MergedResponse {
	return isRecord(v) && Array.isArray(v.prs) && isRecord(v.errors);
}

function isFollowUpsResponse(v: unknown): v is FollowUpsResponse {
	return isRecord(v) && isRecord(v.followUps) && isRecord(v.errors);
}

function isDetailResponse(v: unknown): v is DetailResponse {
	return isRecord(v) && isRecord(v.pr);
}

const isTileId = (v: string): v is TileId => v === 'me' || v === 'approved' || v === 'changes' || v === 'bot';

// ---------------------------------------------------------------------------
// Constants

const SORT_ORDERS: readonly { id: SortOrder; label: string; title: string }[] = [
	{ id: 'review', label: 'Review order', title: 'Ready to ship, approved but blocked, waiting on you, then the rest' },
	{ id: 'newest', label: 'Newest first', title: 'Most recently updated first; a stack stays together' },
];

const MERGED_RANGE_TITLES: Record<MergedRange, string> = {
	'this-week': 'Merged since Monday',
	'last-week': 'Merged from Monday to Sunday of last week',
	'last-30-days': 'Merged in the last 30 days',
};

/** Why a pull request waits on someone, for the tooltips. The rules live in src/waiting.ts. */
const WAIT_REASONS_TITLE =
	"as a requested reviewer or review-team member, as the author when someone else had the last word or changes were requested, or as an assignee or reviewer when the author answered since their last post";
/** The refresh interval that stops the automatic refresh. The refresh button still checks the list. */
const PAUSED = 0;
/** When the refresh is paused, a row counts as old after this long, as with the 1m interval. */
const PAUSED_ROW_AGE_MS = 60_000;
/** The refresh interval of a browser that has none saved, or one that is no longer offered. */
const DEFAULT_INTERVAL_MS = 15 * 60_000;
const INTERVALS: readonly { label: string; ms: number }[] = [
	{ label: '1m', ms: 60_000 },
	{ label: '5m', ms: 300_000 },
	{ label: '15m', ms: 900_000 },
	{ label: 'Pause', ms: PAUSED },
];
/** In "list" mode, the page does not load a row from the list more often than this. */
const LIST_ROW_RETRY_MS = 10_000;
const DORMANT_MS = 60 * 24 * 3600 * 1000;
const DEFAULT_BRANCHES: ReadonlySet<string> = new Set(['trunk', 'main', 'master', 'develop']);
const MAX_PARALLEL = 5; // leaves one browser connection free for the list call

// ---------------------------------------------------------------------------
// Settings

const SETTINGS_KEY = 'shepherd.settings';
const LEGACY_SETTINGS_KEY = 'teamwork.settings'; // saved before the rename to Shepherd

function loadSettings(): Settings {
	const settings: Settings = {
		interval: DEFAULT_INTERVAL_MS,
		theme: null,
		reviewers: null,
		people: [],
		waitingOn: [],
		repos: [],
		labelRepo: null,
		drafts: true,
		dormant: false,
		onlyApproved: false,
		onlyPartial: false,
		tile: null,
		q: '',
		mergedRange: 'this-week',
		shippedOpen: false,
		shippedNeedsFollowUp: false,
		shippedNoApproval: false,
		sort: 'review',
	};
	let saved: unknown;
	try {
		saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || localStorage.getItem(LEGACY_SETTINGS_KEY) || '{}');
	} catch {
		saved = {};
	}
	// Saved values overlay the defaults as-is, like the original Object.assign.
	if (isRecord(saved)) Object.assign(settings, saved);
	if (!isMergedRange(settings.mergedRange)) settings.mergedRange = 'this-week';
	settings.shippedOpen = settings.shippedOpen === true;
	settings.shippedNeedsFollowUp = settings.shippedNeedsFollowUp === true;
	settings.shippedNoApproval = settings.shippedNoApproval === true;
	if (settings.sort !== 'newest') settings.sort = 'review';
	return settings;
}

const S: Settings = loadSettings();

/**
 * The settings that a team or member view keeps from the viewer's own dashboard. The others (bells and
 * filters) name people and repos of the viewer's own settings, so such a view starts them from the defaults.
 */
const DISPLAY_KEYS = ['interval', 'theme', 'sort', 'drafts', 'dormant', 'mergedRange', 'shippedOpen'] as const;
/** True in a team or member view: save only DISPLAY_KEYS, so the view does not change the viewer's filters. */
let saveDisplayOnly = false;

const save = (): void => {
	try {
		let out: unknown = S;
		if (saveDisplayOnly) {
			const stored: unknown = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
			out = { ...(isRecord(stored) ? stored : {}), ...Object.fromEntries(DISPLAY_KEYS.map((k) => [k, S[k]])) };
		}
		localStorage.setItem(SETTINGS_KEY, JSON.stringify(out));
	} catch {
		/* storage unavailable */
	}
};

/** In a team or member view: the filters start from the defaults. */
function resetFilters(): void {
	const defaults: Pick<Settings, 'reviewers' | 'people' | 'waitingOn' | 'repos' | 'labelRepo' | 'onlyApproved' | 'onlyPartial' | 'tile' | 'q' | 'shippedNeedsFollowUp' | 'shippedNoApproval'> = {
		reviewers: null,
		people: [],
		waitingOn: [],
		repos: [],
		labelRepo: null,
		onlyApproved: false,
		onlyPartial: false,
		tile: null,
		q: '',
		shippedNeedsFollowUp: false,
		shippedNoApproval: false,
	};
	Object.assign(S, defaults);
	$<HTMLInputElement>('#q').value = '';
}

const reviewers = (): string[] => S.reviewers ?? [];

// A host page that embeds the client can set `window.SHEPHERD`; see docs/embedding.md.
const RAW_EMBED: unknown = (globalThis as { SHEPHERD?: unknown }).SHEPHERD;
const EMBEDDED = isRecord(RAW_EMBED) && !Array.isArray(RAW_EMBED); // the values that readEmbedOptions() reads
const EMBED = readEmbedOptions(RAW_EMBED);

// The server prints a `#token=` link when SHEPHERD_TOKEN is set. Keep the token in this
// origin's storage (other ports on 127.0.0.1 can't read it) and send it as a header.
// A host page has no token: the client does not read its hash or its storage, change them or reload on them.
const hashToken = EMBEDDED ? '' : (new URLSearchParams(location.hash.slice(1)).get('token') ?? '');
if (hashToken) history.replaceState(null, '', location.pathname + location.search);
const token = pageToken(EMBEDDED, hashToken, () => localStorage);
// Pasting the link into an open dashboard only changes the hash, so reload to pick it up.
if (!EMBEDDED) {
	addEventListener('hashchange', () => {
		if (new URLSearchParams(location.hash.slice(1)).has('token')) location.reload();
	});
}
// The token belongs to this origin. An `apiBase` on another origin never gets it.
const apiToken = sendsToken(EMBED.apiBase, location.origin) ? token : '';

// The element that holds the dashboard. All the markup and styles of the client stay inside it.
const ROOT = mountShell(EMBED);

// Every API call goes through here. `apiHeaders()` gives the order of the headers.
const api = (path: string, init: RequestInit = {}): Promise<Response> => {
	const headers = apiHeaders(EMBED.headers, init.headers, apiToken);
	return fetch(apiUrl(path, EMBED.apiBase, EMBED.apiTrailingSlash), { ...init, headers });
};

// ---------------------------------------------------------------------------
// State

// Assigned in boot() before anything reads it.
let cfg: PublicConfig;
/** What the server supports. Until /api/config answers, every feature waits, so the page asks for none of them. */
let features: Features = { shipped: false, followups: false, herdr: false, settings: false };
// True after boot() sets cfg. While it is false (a banner stopped boot), nothing may load or render data.
let booted = false;
const memberByLogin = new Map<string, TeamMember>(); // lowercased login (either host) -> member
const rows = new Map<string, Row>(); // key -> row
const groupEls = new Map<string, HTMLDivElement>(); // root key -> element
let lastList: number | null = null;
let hostErrors: Record<string, string> = {};
let rate: Record<string, RateLimit> = {};
let listBusy = false;
/** Groups from the latest layout, for the approval chip counts. */
let lastGroups: Group[] = [];
let tickTimer: ReturnType<typeof setTimeout> | undefined;

/** A member's login on a host key. */
function loginOn(m: TeamMember | undefined, host: string): string | undefined {
	return m?.logins[host];
}

/** True when a host key points at github.com (public avatars, the rate-limited API). */
const isDotcom = (host: string): boolean => cfg.hosts[host]?.hostname === 'github.com';
/** The host key for github.com, if one is configured. */
const dotcomHost = (): string | undefined => Object.keys(cfg.hosts).find(isDotcom);
const hostIcon = (host: string): string => (isDotcom(host) ? 'fa-brands fa-github' : 'fa-solid fa-building-shield');

const meMember = (): TeamMember | undefined => cfg.team.find((m) => m.id === cfg.me);
const isMe = (login: string | null | undefined, host: string): boolean =>
	(login || '').toLowerCase() === (loginOn(meMember(), host) || '').toLowerCase();
const member = (login: string | null | undefined): TeamMember | null => memberByLogin.get((login || '').toLowerCase()) || null;
// For a repo that the config does not list, the short name is the repo name.
const repoShort = (host: string, owner: string, name: string): string => findListed(cfg.repos, { host, owner, name })?.short || name;
// The value that the repo filter (S.repos) holds for a repo: the short name of a listed repo, or the full repo key of
// any other repo (no repos in the config, or a host in any-repo mode), so that two repos with the same name get different chips.
const repoFilterKey = (host: string, owner: string, name: string): string =>
	findListed(cfg.repos, { host, owner, name })?.short ?? repoKey({ host, owner, name });
/** A PR can enter the list through several searches. Only the repo's label search sets this flag. */
const labelMatch = (pr: LightPr) =>
	pr.matchesRepoLabels ? findListed(cfg.repos, { host: pr.host, owner: pr.owner, name: pr.repo }) : undefined;

/** True when a host finds PRs outside the listed repos, so the page shows chips for the repos of the rows too. */
const anyRepoMode = (): boolean => Object.values(cfg.hosts).some((h) => Boolean(h.anyRepo));
/** The repos of the listed rows that the config does not list. The settings panel offers them under "Add more repos". */
const rowsUnlisted = (): RepoId[] =>
	unlistedRepos(
		[...rows.values()].filter((r) => !r.gone).map((r) => ({ host: r.light.host, owner: r.light.owner, name: r.light.repo })),
		cfg.repos,
	);
const linearUrl = (key: string): string =>
	`https://linear.app/${encodeURIComponent(cfg.linear?.workspace ?? '')}/issue/${encodeURIComponent(key)}`;

// ---------------------------------------------------------------------------
// Small render helpers

function relTime(iso: string | null | undefined): string {
	if (!iso) return '';
	const s = (Date.now() - new Date(iso).getTime()) / 1000;
	if (s < 45) return 'just now';
	if (s < 3600) return `${Math.round(s / 60)}m ago`;
	if (s < 86400) return `${Math.round(s / 3600)}h ago`;
	if (s < 86400 * 14) return `${Math.round(s / 86400)}d ago`;
	if (s < 86400 * 120) return `${Math.round(s / 604800)}w ago`;
	return new Date(iso).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
}

function hue(str: string): number {
	let h = 0;
	for (const c of str) h = (h * 31 + c.charCodeAt(0)) % 360;
	return h;
}

function initials(login: string): string {
	const m = member(login);
	const name = m?.name || login;
	const parts = name.split(/[\s._-]+/).filter(Boolean);
	return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase() || '?';
}

function displayName(login: string): string {
	return member(login)?.short || login;
}

function avatar(login: string, host: string): string {
	const m = member(login);
	// Avatars come from github.com, so use the person's github.com login when one is known.
	const dotcom = dotcomHost();
	const gh = m ? (dotcom ? m.logins[dotcom] : undefined) : isDotcom(host) ? login : undefined;
	const title = esc(m?.name || login);
	if (gh) {
		return `<img class="sh-avatar" src="https://github.com/${encodeURIComponent(gh)}.png?size=64" alt="" title="${title}" loading="lazy" data-login="${esc(login)}">`;
	}
	return initialsAvatar(login);
}

function initialsAvatar(login: string): string {
	return `<span class="sh-avatar" style="--avatar-bg:hsl(${hue(login)} 45% 48%)" title="${esc(member(login)?.name || login)}">${esc(initials(login))}</span>`;
}

// Replace broken avatar images with initials.
ROOT.addEventListener(
	'error',
	(e) => {
		const img = e.target;
		if (img instanceof HTMLImageElement && img.classList.contains('sh-avatar')) {
			img.outerHTML = initialsAvatar(img.dataset.login || '?');
		}
	},
	true
);

const skel = (w: number): string => `<span class="sh-skel" style="width:${w}px"></span>`;

// ---------------------------------------------------------------------------
// Row model

function rowKeyOf(host: string, owner: string, repo: string, number: number): string {
	return `${host}:${owner}/${repo}#${number}`;
}

function linearKeysLight(light: LightPr): Set<string> {
	const keys = new Set<string>();
	const re = linearKeyRegExp(cfg.linear?.keys ?? []);
	if (!re) return keys;
	for (const [, prefix = '', num = ''] of `${light.title}\n${light.headRefName}`.matchAll(re)) keys.add(`${prefix.toUpperCase()}-${num}`);
	return keys;
}

function linearKeys(row: Row): Set<string> {
	return row.detail ? new Set(row.detail.linear) : linearKeysLight(row.light);
}

/** Approved: GitHub's review decision says so, or someone approved and nobody asked for changes. */
function isApproved(row: Row): boolean {
	const d = row.detail;
	if (!d || d.state !== 'OPEN') return false;
	if (d.reviewDecision === 'APPROVED') return true;
	return d.reviews.some((r) => r.state === 'APPROVED') && !d.reviews.some((r) => r.state === 'CHANGES_REQUESTED');
}

/** True when the PR directly requests a review from this team member. */
/**
 * Why a PR waits on a team member (see src/waiting.ts). Before details load, only requests are known: a direct
 * one, or a review-team request (the search already leaves out drafts) on a PR they didn't write. Knowing the
 * team request early keeps an idle PR that waits on the team visible, so its details load.
 */
function waitReasonsFor(row: Row, id: string): WaitReason[] {
	const m = cfg.team.find((t) => t.id === id);
	if (!m) return [];
	if (row.detail) return waitReasons(row.detail, m);
	if (row.light.requestedFor.includes(id)) return ['requested'];
	const login = m.logins[row.light.host];
	if (row.light.teamRequested && login && login.toLowerCase() !== row.light.author.login.toLowerCase()) return ['team'];
	return [];
}

function waitingOnMember(row: Row, id: string): boolean {
	return waitReasonsFor(row, id).length > 0;
}

function waitingOnMe(row: Row): boolean {
	return waitingOnMember(row, cfg.me);
}

function isDormant(row: Row): boolean {
	return Date.now() - new Date(row.light.updatedAt).getTime() > DORMANT_MS;
}

function createRow(light: LightPr): Row {
	const root = document.createElement('div');
	root.className = 'sh-row';
	root.dataset.key = light.key;
	// data-label names each cell when the columns stack into cards on narrow screens.
	root.innerHTML = `
		<div class="sh-c-pr"></div>
		<div class="sh-c-wait" data-label="Waiting on"></div>
		<div class="sh-c-appr" data-label="Approvals"></div>
		<div class="sh-c-bot" data-label="${esc(cfg.aiReviewLabel)}"></div>
		<div class="sh-c-ppl" data-label="Participants"></div>
		<div class="sh-c-status" data-label="Status"></div>
		<div class="sh-c-upd" data-label="Updated"></div>`;
	const q = (c: string): HTMLElement => $(c, root);
	return {
		key: light.key,
		light,
		detail: null,
		el: { root, pr: q('.sh-c-pr'), wait: q('.sh-c-wait'), appr: q('.sh-c-appr'), bot: q('.sh-c-bot'), ppl: q('.sh-c-ppl'), status: q('.sh-c-status'), upd: q('.sh-c-upd') },
		html: {},
		fetching: false,
		queued: false,
		force: false,
		lastFetch: 0,
		lastTry: 0,
		missing: 0,
		error: null,
		gone: false,
		leavingVisible: false,
		groupKey: null,
		depth: 0,
		parentKey: null,
	};
}

function setCell(row: Row, name: CellName, html: string, flash = true): void {
	if (row.html[name] === html) return;
	const prev = row.html[name];
	const el = row.el[name];
	el.innerHTML = html;
	row.html[name] = html;
	if (flash && prev !== undefined && !prev.includes('class="sh-skel"')) {
		el.classList.remove('sh-flash');
		void el.offsetWidth; // restart the animation
		el.classList.add('sh-flash');
	}
}

// ---------------------------------------------------------------------------
// Cells

type PrVisualState = 'open' | 'draft' | 'merged' | 'closed';
const STATE_ICONS: Record<PrVisualState, string> = {
	open: 'fa-solid fa-code-pull-request',
	draft: 'fa-regular fa-file-lines',
	merged: 'fa-solid fa-code-merge',
	closed: 'fa-solid fa-circle-xmark',
};

const PUSH_POLICY_ICONS = {
	'review-only': 'fa-regular fa-comment-dots',
	'stacked-pr': 'fa-solid fa-code-fork',
	push: 'fa-solid fa-code-commit',
} as const;

/** How changes to the PR's branch should arrive; nothing on your own PRs (always open to pushes) or when no policy covers the PR. */
function pushPolicyPill(l: LightPr): string {
	const p = resolvePushPolicy(cfg, { host: l.host, owner: l.owner, repo: l.repo, author: l.author.login, fork: l.fork });
	if (!p.policy || p.source === 'own') return '';
	return `<span class="sh-push-pill sh-${p.policy}" title="${esc(p.instruction)}"><i class="${PUSH_POLICY_ICONS[p.policy]}"></i>${PUSH_POLICY_LABELS[p.policy]}</span>`;
}

function cellPr(row: Row): string {
	const l = row.light;
	const d = row.detail;
	const state: PrVisualState = d?.state === 'MERGED' ? 'merged' : d?.state === 'CLOSED' ? 'closed' : l.isDraft ? 'draft' : 'open';
	const icon = STATE_ICONS[state];
	const repoIcon = hostIcon(l.host);

	const meta: string[] = [];
	meta.push(
		`<span class="sh-repo-pill" title="${esc(cfg.hosts[l.host]?.hostname)}/${esc(l.owner)}/${esc(l.repo)}"><i class="${repoIcon}"></i>${esc(repoShort(l.host, l.owner, l.repo))}</span>`
	);
	meta.push(`<a class="sh-num" href="${esc(l.url)}" target="_blank" rel="noopener" title="Open ${esc(l.owner)}/${esc(l.repo)}#${l.number}">#${l.number}</a>`);
	if (row.depth === 0 || member(l.author.login) === null || !sameAuthorAsParent(row)) {
		meta.push(`<span class="sh-meta-item" title="Author: ${esc(member(l.author.login)?.name || l.author.login)}">${avatar(l.author.login, l.host)}${esc(displayName(l.author.login))}</span>`);
	}
	const labels = labelMatch(l)?.labels;
	if (labels?.length) meta.push(`<span class="sh-meta-item" title="${esc(labels.join(' + '))}"><i class="fa-solid fa-tags" aria-label="Matches GitHub labels"></i></span>`);
	meta.push(pushPolicyPill(l));
	for (const k of linearKeys(row)) {
		meta.push(`<a class="sh-linear" href="${esc(linearUrl(k))}" target="_blank" rel="noopener" title="Open ${esc(k)} in Linear"><i class="fa-solid fa-ticket"></i>${esc(k)}</a>`);
	}
	meta.push(...herdrChips(row));
	meta.push(...assocChips(row));
	if (row.depth === 0 && !DEFAULT_BRANCHES.has(l.baseRefName) && !d?.parent) {
		meta.push(`<span class="sh-branch" title="Base branch"><i class="fa-solid fa-code-branch"></i> ${esc(l.baseRefName)}</span>`);
	}

	const stackSize = stackOf(row).length;
	const copyTitle =
		stackSize > 1
			? `${state} · Click to copy the URLs of all ${stackSize} PRs in this stack; ${MOD_KEY}+click to copy only this one`
			: `${state} · Click to copy the URL`;

	return `
		<div class="sh-title-line">
			<button class="sh-state-ico sh-${state}" data-copy="${esc(row.key)}" title="${esc(copyTitle)}" aria-label="${esc(copyTitle)}"><i class="sh-ico-state ${icon}"></i><i class="sh-ico-copy fa-regular fa-copy"></i></button>
			<a class="sh-pr-title" href="${esc(l.url)}" target="_blank" rel="noopener" title="${esc(l.title)}">${esc(l.title)}</a>
		</div>
		<div class="sh-pr-meta">${meta.join('')}</div>`;
}

const MOD_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

/** The whole stack, in stack order, when the row is the top of one; otherwise just the row. */
function stackOf(row: Row): Row[] {
	if (row.depth !== 0) return [row];
	const group = lastGroups.find((g) => g.key === row.key);
	return group && group.members.length > 1 ? group.members : [row];
}

/** Copies the row's URL, or every URL in its stack (one per line) unless `onlyThis`. */
async function copyPrUrls(button: HTMLElement, key: string, onlyThis: boolean): Promise<void> {
	const row = rows.get(key);
	if (!row) return;
	const urls = (onlyThis ? [row] : stackOf(row)).map((r) => r.light.url);
	const text = urls.join('\n');
	let ok = true;
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		ok = copyWithTextarea(text);
	}
	const icon = button.querySelector('.sh-ico-copy');
	if (!icon) return;
	const before = icon.className;
	icon.className = ok ? 'fa-solid fa-check' : 'fa-solid fa-triangle-exclamation';
	button.classList.add(ok ? 'sh-copied' : 'sh-copy-failed');
	const tip = showCopyTip(button, ok ? (urls.length > 1 ? `Copied ${urls.length} URLs` : 'Copied') : 'Copy failed');
	setTimeout(() => {
		icon.className = before;
		button.classList.remove('sh-copied', 'sh-copy-failed');
		tip.remove();
	}, 1400);
}

/** A fixed tooltip at the end of the mount element (so no cell or card clips it), kept inside the viewport. */
function showCopyTip(anchor: HTMLElement, text: string): HTMLElement {
	ROOT.querySelector('.sh-copy-tip')?.remove();
	const tip = document.createElement('div');
	tip.className = 'sh-copy-tip';
	tip.setAttribute('role', 'status');
	tip.textContent = text;
	ROOT.appendChild(tip);
	const a = anchor.getBoundingClientRect();
	const t = tip.getBoundingClientRect();
	const margin = 8;
	const left = Math.min(Math.max(a.left + a.width / 2 - t.width / 2, margin), innerWidth - t.width - margin);
	const above = a.top - t.height - 6;
	tip.style.left = `${left}px`;
	tip.style.top = `${above >= margin ? above : a.bottom + 6}px`;
	return tip;
}

/** Fallback for pages served over plain http (no Clipboard API outside localhost). */
function copyWithTextarea(text: string): boolean {
	const ta = document.createElement('textarea');
	ta.value = text;
	ta.setAttribute('readonly', '');
	ta.style.position = 'fixed';
	ta.style.opacity = '0';
	document.body.appendChild(ta);
	ta.select();
	try {
		return document.execCommand('copy');
	} catch {
		return false;
	} finally {
		ta.remove();
	}
}

function sameAuthorAsParent(row: Row): boolean {
	const parent = row.parentKey ? rows.get(row.parentKey) : undefined;
	return !!parent && parent.light.author.login === row.light.author.login;
}

function assocChips(row: Row): string[] {
	const l = row.light;
	const d = row.detail;
	const chips = new Map<string, string>(); // key -> html
	const add = (key: string, html: string): void => {
		if (!chips.has(key)) chips.set(key, html);
	};
	const tracked = (key: string): Row | null => {
		const r = rows.get(key);
		return r && !r.gone ? r : null;
	};
	const inMyGroup = (key: string): boolean => tracked(key)?.groupKey === row.groupKey;
	const chip = (key: string, url: string, label: string, title: string, extra = ''): string => {
		const r = tracked(key);
		const st = r?.detail?.state === 'MERGED' ? 'merged' : r ? 'open' : '';
		return `<a class="sh-assoc" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(title)}">${extra}<span class="sh-dot ${st ? `sh-${st}` : ''}"></span>${esc(label)}</a>`;
	};

	if (d?.parent) {
		const pk = rowKeyOf(l.host, l.owner, l.repo, d.parent.number);
		if (!tracked(pk)) {
			add(pk, chip(pk, d.parent.url, `on #${d.parent.number}`, `Stacked on #${d.parent.number} by ${d.parent.author}: ${d.parent.title}`, '<i class="fa-solid fa-layer-group"></i>'));
		}
	}
	for (const s of d?.stackedOnThis || []) {
		const sk = rowKeyOf(l.host, l.owner, l.repo, s.number);
		if (!tracked(sk)) add(sk, chip(sk, s.url, `#${s.number} on this`, `#${s.number} by ${s.author} is stacked on this: ${s.title}`, '<i class="fa-solid fa-layer-group"></i>'));
	}
	for (const ref of d?.refs || []) {
		if (inMyGroup(ref.key)) continue;
		const label = `${repoShort(ref.host, ref.owner, ref.repo)}#${ref.number}`;
		const t = tracked(ref.key);
		add(ref.key, chip(ref.key, ref.url, label, t ? `Mentioned: ${t.light.title}` : 'Mentioned in the description', '<i class="fa-solid fa-link"></i>'));
	}
	for (const n of d?.hashRefs || []) {
		const k = rowKeyOf(l.host, l.owner, l.repo, n);
		const t = tracked(k);
		if (!t || inMyGroup(k)) continue;
		add(k, chip(k, t.light.url, `#${n}`, `Mentioned: ${t.light.title}`, '<i class="fa-solid fa-link"></i>'));
	}
	const mine = linearKeys(row);
	if (mine.size) {
		for (const other of rows.values()) {
			if (other === row || other.gone || other.groupKey === row.groupKey) continue;
			const shared = [...linearKeys(other)].find((k) => mine.has(k));
			if (!shared) continue;
			const ol = other.light;
			add(other.key, chip(other.key, ol.url, `${repoShort(ol.host, ol.owner, ol.repo)}#${ol.number}`, `Same ticket (${shared}): ${ol.title}`, '<i class="fa-solid fa-ticket"></i>'));
		}
	}
	const all = [...chips.values()];
	if (all.length > 5) return [...all.slice(0, 5), `<span class="sh-assoc" title="${all.length - 5} more related pull requests">+${all.length - 5}</span>`];
	return all;
}

function cellWait(row: Row): string {
	const d = row.detail;
	const host = row.light.host;
	if (!d) {
		return row.light.requestedFor.includes(cfg.me)
			? `<span class="sh-you-pill" title="Your review is requested">${avatar(loginOn(meMember(), host) ?? '', host)}You</span>`
			: skel(70);
	}
	const parts: string[] = [];
	const users = [...d.requested.users].sort((a, b) => Number(isMe(b.login, host)) - Number(isMe(a.login, host)));
	for (const u of users) {
		if (isMe(u.login, host)) {
			parts.push(`<span class="sh-you-pill" title="Your review is requested">${avatar(u.login, host)}You</span>`);
			continue;
		}
		const m = member(u.login);
		const watched = m && reviewers().includes(m.id);
		parts.push(`<span class="sh-avatar-wrap ${watched ? 'sh-watch' : ''}" title="${esc(m?.name || u.name || u.login)}">${avatar(u.login, host)}</span>`);
	}
	// Beyond review requests: your team's request, your turn, and changes waiting on the author.
	const mine = waitReasonsFor(row, cfg.me);
	if (!mine.includes('requested') && mine.length) {
		const why = mine.map((r) => WAIT_REASON_TEXT[r]).join('; ');
		const icon = mine.includes('team') ? '<i class="fa-solid fa-users"></i>' : '';
		parts.unshift(`<span class="sh-you-pill" title="Waiting on you: ${esc(why)}">${avatar(loginOn(meMember(), host) ?? '', host)}You${icon}</span>`);
	}
	if (changesRequestedPending(d) && !isMe(d.author.login, host)) {
		parts.push(
			`<span class="sh-author-pill" title="Changes requested; waiting on ${esc(member(d.author.login)?.name || d.author.login)} to push">${avatar(d.author.login, host)}Author</span>`
		);
	}
	const teams = d.requested.teams;
	for (const t of teams.slice(0, 2)) parts.push(`<span class="sh-team-chip" title="Team: ${esc(t.name)}"><i class="fa-solid fa-users"></i>${esc(t.slug)}</span>`);
	if (teams.length > 2) parts.push(`<span class="sh-team-chip" title="${esc(teams.slice(2).map((t) => t.slug).join(', '))}">+${teams.length - 2}</span>`);
	if (!parts.length) return `<span class="sh-muted" title="No review is requested">—</span>`;
	return `<div class="sh-stack">${parts.join('')}</div>`;
}

function cellApprovals(row: Row): string {
	const d = row.detail;
	if (!d) return skel(56);
	const host = row.light.host;
	const approved = d.reviews.filter((r) => r.state === 'APPROVED');
	const changes = d.reviews.filter((r) => r.state === 'CHANGES_REQUESTED');
	if (!approved.length && !changes.length) return `<span class="sh-muted" title="Nobody approved or requested changes yet">None yet</span>`;
	const badge = (r: PrDetail['reviews'][number]): string => {
		const ok = r.state === 'APPROVED';
		const who = esc(member(r.login)?.name || r.login);
		const verb = ok ? 'approved' : 'requested changes';
		return `<span class="sh-avatar-wrap ${isMe(r.login, host) ? 'sh-you' : ''}" title="${who} ${verb} ${esc(relTime(r.submittedAt))}">${avatar(r.login, host)}<span class="sh-badge ${ok ? 'sh-ok' : 'sh-bad'}"><i class="fa-solid ${ok ? 'fa-check' : 'fa-xmark'}"></i></span></span>`;
	};
	const all = [...approved, ...changes];
	const said = all.map((r) => `${member(r.login)?.name || r.login} ${r.state === 'APPROVED' ? 'approved' : 'requested changes'}`).join(', ');
	const names =
		all.length <= 2
			? `<span class="sh-appr-names" title="${esc(said)}">${all.map((r) => esc(isMe(r.login, host) ? 'You' : displayName(r.login))).join(', ')}</span>`
			: `<span class="sh-appr-names" title="${esc(said)}">${approved.length} approved${changes.length ? `, ${changes.length} changes` : ''}</span>`;
	return `<div class="sh-stack">${all.map(badge).join('')}${names}</div>`;
}

function cellBot(row: Row): string {
	const { host, owner, repo } = row.light;
	if (!reviewBot(cfg, host, owner)) return `<span class="sh-muted" title="No ${esc(cfg.aiReviewLabel)} bot for ${esc(owner)} on ${esc(cfg.hosts[host]?.hostname)}">n/a</span>`;
	const d = row.detail;
	if (!d) return skel(48);
	const b = d.bot;
	// The review is older than the newest commit: a new one may be on its way, so "Clear" would say too much.
	const behind = b?.current === false ? `Last ${cfg.aiReviewLabel} ${relTime(b.reviewedAt)}, newest commit ${relTime(d.lastCommitAt)}: the review does not cover the head` : '';
	if (b && !b.open && behind) return `<span class="sh-bot-behind" title="${esc(behind)}"><i class="fa-solid fa-clock-rotate-left"></i>Behind</span>`;
	if (!b || !b.open) return `<span class="sh-bot-clear" title="No unresolved ${esc(cfg.aiReviewLabel)} threads"><i class="fa-solid fa-circle-check"></i>Clear</span>`;
	const minor = b.open - b.blocking;
	// Only repeat the numbers when the total is split across both kinds.
	const both = b.blocking && minor;
	const split = [
		b.blocking ? `<span class="sh-sev sh-block" title="${b.blocking} medium or higher, not nits">${both ? `${b.blocking} ` : ''}fix</span>` : '',
		minor ? `<span class="sh-sev sh-minor" title="${minor} low, info or nit">${both ? `${minor} ` : ''}minor</span>` : '',
	].join('');
	const outdated = b.outdated ? `, ${b.outdated} on outdated code` : '';
	const stale = behind ? `<i class="sh-bot-behind fa-solid fa-clock-rotate-left"></i>` : '';
	return `<button class="sh-bot-btn" data-bot="${esc(row.key)}" title="${b.open} unresolved ${esc(cfg.aiReviewLabel)} thread${b.open === 1 ? '' : 's'}${outdated}${behind ? `. ${esc(behind)}` : ''}"><i class="fa-solid fa-robot"></i><span class="sh-n">${b.open}</span><span class="sh-split">${split}</span>${stale}</button>`;
}

function cellParticipants(row: Row): string {
	const d = row.detail;
	if (!d) return skel(60);
	const host = row.light.host;
	const people = d.participants || [];
	const latest = people[0];
	const label = (p: { login: string }): string => (isMe(p.login, host) ? 'You' : displayName(p.login));
	const last = lastActivityLine(row);
	if (!latest) return `<div class="sh-ppl-top"><span class="sh-muted" title="Nobody but the author has commented, reviewed or committed yet">Nobody yet</span></div>${last}`;
	const shown = people.slice(0, 5).map((p) => {
		const when = p.lastActive ? `active ${relTime(p.lastActive)}` : 'no activity yet';
		return `<span class="sh-avatar-wrap ${isMe(p.login, host) ? 'sh-you' : ''}" title="${esc(member(p.login)?.name || p.name || p.login)} · ${esc(when)}">${avatar(p.login, host)}</span>`;
	});
	const more = people.length > 5 ? `<span class="sh-pile-more" title="${esc(people.slice(5).map(label).join(', '))}">+${people.length - 5}</span>` : '';
	const names =
		people.length <= 2
			? people.map(label).join(', ')
			: `${label(latest)}${latest.lastActive ? ` ${relTime(latest.lastActive).replace(' ago', '')}` : ''}`;
	return `<div class="sh-ppl-top"><div class="sh-pile">${shown.join('')}${more}</div><span class="sh-appr-names" title="Most recently active first">${esc(names)}</span></div>${last}`;
}

const ACTIVITY_ICONS: Record<LastActivity['kind'], string> = {
	comment: 'fa-regular fa-comment',
	review: 'fa-regular fa-eye',
	commit: 'fa-solid fa-code-commit',
};

/**
 * Who acted last (author included, bots excluded). Marked as "your turn" when someone else
 * had the last word on a PR you wrote, or the author answered on a PR you're assigned to.
 */
function lastActivityLine(row: Row): string {
	const d = row.detail;
	const a = d?.lastActivity;
	if (!d || !a) return '';
	const host = row.light.host;
	const mine = isMe(a.login, host);
	const me = meMember();
	const yourTurn = me ? isTurnOf(d, me) || awaitsReply(d, me) : false;
	const isAuthor = a.login === d.author.login;
	const who = mine ? 'You' : displayName(a.login);
	const verb = { comment: 'commented', review: 'reviewed', commit: 'pushed' }[a.kind];
	const title = `${mine ? 'You' : member(a.login)?.name || a.login}${isAuthor ? ' (author)' : ''} ${verb} ${relTime(a.at)}${yourTurn ? ' — your turn' : ''}`;
	return `<span class="sh-last-act ${yourTurn ? 'sh-turn' : ''}" title="${esc(title)}"><i class="${ACTIVITY_ICONS[a.kind]}"></i>${esc(who)}${isAuthor && !mine ? ' (author)' : ''} · ${esc(relTime(a.at).replace(' ago', ''))}</span>`;
}

const CI_ICONS: Record<string, string> = {
	success: 'fa-solid fa-circle-check',
	failure: 'fa-solid fa-circle-xmark',
	error: 'fa-solid fa-circle-exclamation',
	pending: 'fa-solid fa-circle-half-stroke',
	expected: 'fa-regular fa-clock',
};

const QUIET_BASE_AGE_HOURS = 7 * 24;

/** A pill for an open PR's base age: past the repo limit it warns; without a limit it only shows once the base is a week old. */
function baseAgePill(d: PrDetail): string {
	const b = d.baseAge;
	if (!b) return '';
	const limit = b.limitHours;
	const hours = baseAgeHours(b);
	if (hours === null) {
		// Unknown is never shown as fresh, but only matters when there is a limit to check against.
		return limit === null ? '' : `<span class="sh-base-pill" title="${esc(`Could not check how old the base is: ${b.error ?? 'unknown error'}`)}">base ?</span>`;
	}
	const old = baseTooOld(b) === true;
	const showFrom = limit === null ? QUIET_BASE_AGE_HOURS : limit / 2;
	if (!old && hours < showFrom) return '';
	const age = hours < 48 ? `${Math.floor(hours)}h` : `${Math.floor(hours / 24)}d`;
	const behind = b.behindBy === null ? '' : `, ${b.behindBy} commit${b.behindBy === 1 ? '' : 's'} behind`;
	const title = `Branched from ${b.against} ${age} ago${behind}${limit === null ? '' : ` · limit ${limit}h`}`;
	return `<span class="${old ? 'sh-base-pill sh-old' : 'sh-base-pill'}" title="${esc(title)}"><i class="fa-solid fa-code-branch"></i> base ${age} old</span>`;
}

function cellStatus(row: Row): string {
	const d = row.detail;
	const parts: string[] = [];
	if (d?.state === 'MERGED') parts.push(`<span class="sh-merged-pill" title="${esc(`Merged ${relTime(d.mergedAt)}`.trim())}"><i class="fa-solid fa-code-merge"></i> Merged</span>`);
	else if (d?.state === 'CLOSED') parts.push(`<span class="sh-draft-pill" title="Closed without merging">Closed</span>`);
	else if (row.light.isDraft) parts.push(`<span class="sh-draft-pill" title="Draft: not marked as ready for review">Draft</span>`);
	if (!d) return parts.join('') || skel(40);
	const ci = (d.checks || '').toLowerCase();
	const ciIcon = CI_ICONS[ci];
	if (ciIcon) parts.push(`<i class="sh-ci-${ci} ${ciIcon}" title="Checks: ${ci}"></i>`);
	parts.push(baseAgePill(d));
	if (d.mergeable === 'CONFLICTING') parts.push(`<i class="sh-conflict fa-solid fa-code-compare" title="Merge conflicts"></i>`);
	if (d.reviewDecision === 'APPROVED' && d.state === 'OPEN') parts.push(`<i class="fa-solid fa-thumbs-up" style="color:var(--ok)" title="Review decision: approved"></i>`);
	if (d.size) parts.push(`<span class="sh-size" title="${d.size.files} files"><span class="sh-add">+${d.size.additions}</span> <span class="sh-del">−${d.size.deletions}</span></span>`);
	return `<div class="sh-status">${parts.join('')}</div>`;
}

function cellUpdated(row: Row): string {
	const busy = row.fetching || row.queued;
	const checked = row.lastFetch ? `checked ${relTime(new Date(row.lastFetch).toISOString())}` : 'not checked yet';
	const title = row.error ? `Last refresh failed: ${row.error}` : `Updated ${new Date(row.light.updatedAt).toLocaleString()} · ${checked}`;
	const icon = row.error ? 'fa-solid fa-triangle-exclamation' : 'fa-solid fa-rotate';
	return `<span class="sh-upd-time" title="${esc(title)}">${esc(relTime(row.light.updatedAt))}</span><button class="sh-row-refresh ${busy ? 'sh-busy' : ''} ${row.error ? 'sh-err' : ''}" data-refresh="${esc(row.key)}" title="${esc(title)} — click to refresh this row"><i class="${icon}"></i></button>`;
}

function renderRow(row: Row): void {
	row.el.root.classList.toggle('sh-child', row.depth > 0);
	// One level of indent shows the stack; deeper PRs stay in order at the same inset.
	row.el.root.style.setProperty('--depth', String(Math.min(row.depth, 1)));
	row.el.root.classList.toggle('sh-merged', row.detail?.state === 'MERGED');
	row.el.root.classList.toggle('sh-closed', row.detail?.state === 'CLOSED');
	row.el.root.classList.toggle('sh-draft', row.light.isDraft && row.detail?.state !== 'MERGED' && row.detail?.state !== 'CLOSED');
	setCell(row, 'pr', cellPr(row), false);
	setCell(row, 'wait', cellWait(row));
	setCell(row, 'appr', cellApprovals(row));
	setCell(row, 'bot', cellBot(row));
	setCell(row, 'ppl', cellParticipants(row));
	setCell(row, 'status', cellStatus(row));
	setCell(row, 'upd', cellUpdated(row), false);
}

// ---------------------------------------------------------------------------
// Filters

function inScope(row: Row): boolean {
	if (row.gone) return false;
	if (!S.drafts && row.light.isDraft) return false;
	// Only a review request keeps a dormant PR here. The other reasons need details, and a hidden row never loads them.
	if (!S.dormant && isDormant(row) && !waitReasonsFor(row, cfg.me).some((r) => r === 'requested' || r === 'team')) return false;
	return true;
}

function matchesFilters(row: Row, { ignoreTile = false }: { ignoreTile?: boolean } = {}): boolean {
	if (!inScope(row)) return false;
	const l = row.light;
	if (S.repos.length && !S.repos.includes(repoFilterKey(l.host, l.owner, l.repo))) return false;
	if (S.labelRepo) {
		const repo = labelMatch(l);
		if (!repo || repoKey(repo) !== S.labelRepo) return false;
	}
	// Names filter by owner; clocks by who the PR is waiting on. Each is "any of", and the two combine with AND.
	if (S.people.length) {
		const authorId = member(l.author.login)?.id;
		if (authorId === undefined || !S.people.includes(authorId)) return false;
	}
	if (S.waitingOn.length && !S.waitingOn.some((id) => waitingOnMember(row, id))) return false;
	if (S.q) {
		const hay = `${l.title} ${l.headRefName} ${l.repo} #${l.number} ${l.author.login} ${displayName(l.author.login)} ${[...linearKeys(row)].join(' ')}`.toLowerCase();
		if (!S.q.toLowerCase().split(/\s+/).every((t) => hay.includes(t))) return false;
	}
	if (!ignoreTile && S.tile) {
		const d = row.detail;
		if (S.tile === 'me' && !waitingOnMe(row)) return false;
		if (S.tile === 'approved' && !isApproved(row)) return false;
		if (S.tile === 'changes' && !d?.reviews.some((r) => r.state === 'CHANGES_REQUESTED')) return false;
		if (S.tile === 'bot' && !((d?.bot?.open ?? 0) > 0)) return false;
	}
	return true;
}

// ---------------------------------------------------------------------------
// Grouping (stacked PRs) and layout

function computeGroups(): Group[] {
	const live = [...rows.values()].filter((r) => !r.gone || r.leavingVisible);
	const byHead = new Map<string, Row>();
	const refKey = (r: Row, branch: string): string => `${r.light.host}:${r.light.owner}/${r.light.repo}@${branch}`;
	for (const r of live) byHead.set(refKey(r, r.light.headRefName), r);

	const parentOf = new Map<string, string>();
	for (const r of live) {
		let p: Row | null | undefined = DEFAULT_BRANCHES.has(r.light.baseRefName) ? null : byHead.get(refKey(r, r.light.baseRefName));
		if (!p && r.detail?.parent) p = rows.get(rowKeyOf(r.light.host, r.light.owner, r.light.repo, r.detail.parent.number));
		if (p && p !== r && live.includes(p)) parentOf.set(r.key, p.key);
	}
	// Break cycles defensively.
	for (const r of live) {
		const seen = new Set([r.key]);
		let k = parentOf.get(r.key);
		while (k) {
			if (seen.has(k)) {
				parentOf.delete(r.key);
				break;
			}
			seen.add(k);
			k = parentOf.get(k);
		}
	}
	const children = new Map<string, Row[]>();
	for (const [c, p] of parentOf) {
		let list = children.get(p);
		if (!list) children.set(p, (list = []));
		const child = rows.get(c);
		if (child) list.push(child);
	}
	const groups: Group[] = [];
	for (const r of live) {
		if (parentOf.has(r.key)) continue;
		const members: Row[] = [];
		const walk = (node: Row, depth: number): void => {
			node.depth = depth;
			node.parentKey = parentOf.get(node.key) || null;
			node.groupKey = r.key;
			members.push(node);
			for (const c of (children.get(node.key) || []).sort((a, b) => a.light.number - b.light.number)) walk(c, depth + 1);
		};
		walk(r, 0);
		const open = members.filter((m) => !m.gone);
		const approvedCount = open.filter(isApproved).length;
		groups.push({
			key: r.key,
			members,
			you: members.some(waitingOnMe),
			// A stack is ready only when all of it is; rows already leaving (merged) don't count.
			approved: open.length > 0 && approvedCount === open.length,
			partial: approvedCount > 0 && approvedCount < open.length,
			blocked: open.length > 0 && approvedCount === open.length && open.some((m) => m.detail !== null && hasBlockers(m.detail)),
			updated: Math.max(...members.map((m) => new Date(m.light.updatedAt).getTime())),
		});
	}
	// Review order: ready to land first (approved, and nothing in src/ready.ts blocks it), then approved but blocked,
	// then what waits on you, then most recently updated.
	// "Newest first" uses only the newest update in each group. The band borders stay in both orders.
	const band = (g: Group): number => (g.approved ? (g.blocked ? 1 : 2) : 0);
	if (S.sort === 'newest') groups.sort((a, b) => b.updated - a.updated);
	else groups.sort((a, b) => band(b) - band(a) || Number(b.you) - Number(a.you) || b.updated - a.updated);
	return groups;
}

let layoutPending = false;
function scheduleLayout(): void {
	if (layoutPending) return;
	layoutPending = true;
	requestAnimationFrame(() => {
		layoutPending = false;
		layout();
	});
}

function layout(): void {
	// Before boot (or when a banner stopped it), there is no config and no list to show.
	if (!booted) return;
	// A saved repo filter follows its repo into or out of the listed repos (for example after "Add more repos").
	const repoFilter = reconcileRepoFilter(
		S.repos,
		cfg.repos,
		[...rows.values()].filter((r) => !r.gone).map((r) => ({ host: r.light.host, owner: r.light.owner, name: r.light.repo })),
	);
	if (repoFilter.join('\n') !== S.repos.join('\n')) {
		S.repos = repoFilter;
		save();
	}
	const container = $('#groups');
	const before = new Map<Element, number>();
	for (const el of container.children) before.set(el, el.getBoundingClientRect().top);

	const groups = computeGroups();
	lastGroups = groups;
	const wanted: HTMLDivElement[] = [];
	const usedKeys = new Set<string>();
	for (const g of groups) {
		// Approval chips filter whole groups (a stack is never split), like the repo chips: none selected shows all.
		if ((S.onlyApproved || S.onlyPartial) && !((S.onlyApproved && g.approved) || (S.onlyPartial && g.partial))) continue;
		if (!g.members.some((m) => matchesFilters(m) || m.leavingVisible)) continue;
		let gel = groupEls.get(g.key);
		if (!gel) {
			gel = document.createElement('div');
			gel.className = 'sh-group';
			gel.dataset.key = g.key;
			groupEls.set(g.key, gel);
		}
		const groupEl = gel;
		g.members.forEach((m, i) => {
			if (groupEl.children[i] !== m.el.root) groupEl.insertBefore(m.el.root, groupEl.children[i] || null);
		});
		while (gel.children.length > g.members.length) gel.lastElementChild?.remove();
		gel.classList.toggle('sh-you', g.you);
		gel.classList.toggle('sh-approved', g.approved && !g.blocked);
		gel.classList.toggle('sh-approved-blocked', g.blocked);
		usedKeys.add(g.key);
		wanted.push(gel);
	}
	wanted.forEach((gel, i) => {
		if (container.children[i] !== gel) container.insertBefore(gel, container.children[i] || null);
	});
	while (container.children.length > wanted.length) container.lastElementChild?.remove();
	for (const k of [...groupEls.keys()]) if (!usedKeys.has(k)) groupEls.delete(k);

	for (const r of rows.values()) renderRow(r);

	// FLIP: animate groups that moved.
	for (const el of wanted) {
		const prev = before.get(el);
		if (prev === undefined) continue;
		const dy = prev - el.getBoundingClientRect().top;
		if (Math.abs(dy) < 2) continue;
		el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], { duration: 380, easing: 'cubic-bezier(.2,.8,.2,1)' });
	}

	const empty = $('#empty');
	empty.hidden = wanted.length > 0;
	if (!wanted.length) {
		empty.innerHTML = lastList
			? `<i class="fa-regular fa-face-smile"></i>Nothing matches these filters.`
			: `<i class="fa-solid fa-spinner fa-spin"></i>Loading pull requests…`;
	}
	renderChrome();
}

// ---------------------------------------------------------------------------
// Header, tiles, filter chips

type RepoChip = { key: string; label: string; icon: string; n: number };

/**
 * The repo chips: one for each repo of the config, then one for each other repo of the listed rows (when the config has
 * no repos, or a host is in any-repo mode), then a chip with a count of 0 for each selected repo with no chip (from a
 * saved filter), so that the user can clear it. Listed repos keep the config's order and short names. The other chips
 * are in label order; the label is the repo name, or `owner/name` when two of them have the same name.
 */
function repoChips(inScopeRows: Row[]): RepoChip[] {
	const listed = cfg.repos.map((r) => ({
		key: r.short,
		label: r.short,
		icon: hostIcon(r.host),
		n: inScopeRows.filter((x) => findListed([r], { host: x.light.host, owner: x.light.owner, name: x.light.repo })).length,
	}));
	const others = new Map<string, RepoChip>();
	if (!cfg.repos.length || anyRepoMode()) {
		for (const id of rowsUnlisted()) others.set(repoKey(id), { key: repoKey(id), label: '', icon: hostIcon(id.host), n: 0 });
		for (const r of inScopeRows) {
			const chip = others.get(repoKey({ host: r.light.host, owner: r.light.owner, name: r.light.repo }));
			if (chip) chip.n++;
		}
	}
	const unknown = unknownSelectedRepos(S.repos, [...listed.map((c) => c.key), ...others.keys()]);
	// A saved key in the form host:owner/name gets a label like the other chips; an old short name keeps its text.
	for (const key of unknown) if (parseRepoKey(key).host) others.set(key, { key, label: '', icon: 'fa-solid fa-code-branch', n: 0 });
	const list = [...others.values()];
	const labels = repoChipLabels(
		list.map((c) => parseRepoKey(c.key)),
		(host) => cfg.hosts[host]?.label || cfg.hosts[host]?.hostname || host,
		cfg.repos.map((r) => r.short),
	);
	list.forEach((c, i) => (c.label = labels[i]!));
	const oldShort = unknown.filter((key) => !parseRepoKey(key).host).map((key) => ({ key, label: key, icon: 'fa-solid fa-code-branch', n: 0 }));
	return [...listed, ...list.sort((a, b) => a.label.localeCompare(b.label)), ...oldShort];
}

/** The number of repos the dashboard covers: the listed repos plus the other repos of the listed rows. */
const repoCount = (): number => cfg.repos.length + (!cfg.repos.length || anyRepoMode() ? rowsUnlisted().length : 0);

function renderChrome(): void {
	if (!booted) return;
	const scoped = [...rows.values()].filter((r) => matchesFilters(r, { ignoreTile: true }));
	const count = (fn: (r: Row) => unknown): number => scoped.filter((r) => fn(r)).length;
	const botOpen = scoped.reduce((n, r) => n + (r.detail?.bot?.open || 0), 0);
	const tiles: Tile[] = [
		{ id: 'me', cls: 'you', icon: 'fa-solid fa-hand-point-right', label: 'Waiting on you', title: `Show only pull requests waiting on you: ${WAIT_REASONS_TITLE}`, value: count(waitingOnMe) },
		{ id: 'approved', cls: 'ok', icon: 'fa-solid fa-check', label: 'Approved', title: 'Show only approved pull requests', value: count(isApproved) },
		{ id: 'changes', cls: 'bad', icon: 'fa-solid fa-arrow-rotate-left', label: 'Changes requested', title: 'Show only pull requests with changes requested', value: count((r) => r.detail?.reviews.some((x) => x.state === 'CHANGES_REQUESTED')) },
		{ id: 'bot', cls: 'bot', icon: 'fa-solid fa-robot', label: `${cfg.aiReviewLabel} open`, title: 'Show only pull requests with unresolved threads from the review bot', value: count((r) => (r.detail?.bot?.open ?? 0) > 0), note: botOpen ? `${botOpen} threads` : '' },
		{ id: null, cls: 'all', icon: 'fa-solid fa-code-pull-request', label: 'Open PRs', title: 'Clear the tile filter and show all pull requests', value: scoped.length },
	];
	const html = tiles
		.map(
			(t) => `<button class="sh-tile sh-${t.cls}" data-tile="${t.id ?? ''}" aria-pressed="${S.tile === t.id && t.id !== null}" title="${esc(t.title)}">
				<div class="sh-t-label"><i class="${t.icon}"></i>${t.label}</div>
				<div class="sh-t-value">${t.value}${t.note ? `<span class="sh-t-note">${t.note}</span>` : ''}</div>
			</button>`
		)
		.join('');
	const tilesEl = $('#tiles');
	if (tilesEl.innerHTML !== html) tilesEl.innerHTML = html;

	// People: filter by person; bell toggles "show PRs that request this person's review or have them as an assignee".
	const inScopeRows = [...rows.values()].filter(inScope);
	const people = cfg.team
		.map((m) => {
			const n = inScopeRows.filter((r) => member(r.light.author.login)?.id === m.id).length;
			const on = S.people.includes(m.id);
			const waiting = S.waitingOn.includes(m.id);
			const waitN = inScopeRows.filter((r) => waitingOnMember(r, m.id)).length;
			const bell = reviewers().includes(m.id);
			const who = m.id === cfg.me ? 'you' : m.short;
			return `<span class="sh-person ${on ? 'sh-on' : ''}">
				<button class="sh-p-main" data-person="${esc(m.id)}" title="Show only pull requests ${m.id === cfg.me ? 'you' : esc(m.name)} wrote">${avatar(Object.values(m.logins)[0] ?? '', Object.keys(m.logins)[0] ?? '')}${esc(m.short)} <span class="sh-count">${n}</span></button>
				<button class="sh-p-wait ${waiting ? 'sh-on' : ''}" data-wait="${esc(m.id)}" title="Show only pull requests waiting on ${esc(who)} (${waitN}): ${WAIT_REASONS_TITLE}"><i class="fa-${waiting ? 'solid' : 'regular'} fa-hourglass-half"></i>${waitN ? `<span class="sh-count">${waitN}</span>` : ''}</button>
				<button class="sh-p-bell ${bell ? 'sh-on' : ''}" data-bell="${esc(m.id)}" title="${bell ? 'Hide' : 'Include'} pull requests that request a review from ${esc(who)} or have ${esc(who)} as an assignee"><i class="fa-${bell ? 'solid' : 'regular'} fa-bell"></i></button>
			</span>`;
		})
		.join('');
	const peopleEl = $('#people');
	if (peopleEl.innerHTML !== people) peopleEl.innerHTML = people;

	const repos = repoChips(inScopeRows)
		.map(({ key, label, icon, n }) => {
			const on = S.repos.includes(key);
			return `<button class="sh-chip-btn ${on ? 'sh-on' : ''}" data-repo="${esc(key)}" title="Show only pull requests in ${esc(label)}"><i class="${icon}"></i>${esc(label)} <span class="sh-count">${n}</span></button>`;
		})
		.join('');
	const labelButtons = cfg.repos.map((repo) => {
		if (!repo.labels?.length) return '';
		const key = repoKey(repo);
		const on = S.labelRepo === key;
		const count = inScopeRows.filter((row) => labelMatch(row.light) === repo).length;
		const labels = repo.labels.join(' + ');
		return `<button class="sh-chip-btn ${on ? 'sh-on' : ''}" data-label-repo="${esc(key)}" aria-pressed="${on}" title="Show PRs in ${esc(repo.owner)}/${esc(repo.name)} with all these labels"><i class="fa-solid fa-tags"></i>${esc(repo.short)} · ${esc(labels)} <span class="sh-count">${count}</span></button>`;
	}).join('');
	const reposEl = $('#repos');
	if (reposEl.innerHTML !== repos + labelButtons) reposEl.innerHTML = repos + labelButtons;

	const dormantN = [...rows.values()].filter((r) => !r.gone && isDormant(r)).length;
	const draftN = [...rows.values()].filter((r) => !r.gone && r.light.isDraft).length;
	const scopedGroups = lastGroups.filter((g) => g.members.some(inScope));
	const approvedN = scopedGroups.filter((g) => g.approved).length;
	const partialN = scopedGroups.filter((g) => g.partial).length;
	// Approval chips filter like the repo chips: select any combination, or none for all.
	const approvals = `
		<button class="sh-chip-btn ${S.onlyApproved ? 'sh-on' : ''}" data-toggle="onlyApproved" title="Show only approved pull requests and fully approved stacks (combine with Partially approved)"><i class="fa-solid fa-check"></i>Approved <span class="sh-count">${approvedN}</span></button>
		<button class="sh-chip-btn ${S.onlyPartial ? 'sh-on' : ''}" data-toggle="onlyPartial" title="Show only stacks where some pull requests are approved (combine with Approved)"><i class="fa-solid fa-list-check"></i>Partially approved <span class="sh-count">${partialN}</span></button>`;
	const approvalsEl = $('#approvals');
	if (approvalsEl.innerHTML !== approvals) approvalsEl.innerHTML = approvals;
	const toggles = `
		<button class="sh-chip-btn ${S.drafts ? 'sh-on' : ''}" data-toggle="drafts" title="Show draft pull requests"><i class="fa-regular fa-file-lines"></i>Drafts <span class="sh-count">${draftN}</span></button>
		<button class="sh-chip-btn ${S.dormant ? 'sh-on' : ''}" data-toggle="dormant" title="Show pull requests with no update for 60+ days · The ones that request your review show either way"><i class="fa-solid fa-moon"></i>Dormant 60d+ <span class="sh-count">${dormantN}</span></button>`;
	const togglesEl = $('#toggles');
	if (togglesEl.innerHTML !== toggles) togglesEl.innerHTML = toggles;

	// The collapsed filter button counts chips that differ from their defaults, so a short list is explained.
	// A sort other than Review order also counts, because the panel hides the sort control.
	const activeFilters =
		S.people.length + S.waitingOn.length + S.repos.length + Number(!!S.labelRepo) + Number(S.onlyApproved) + Number(S.onlyPartial) + Number(!S.drafts) + Number(S.dormant) +
		Number(S.sort !== 'review');
	const filtersCount = $('#filters-count');
	filtersCount.hidden = !activeFilters;
	filtersCount.textContent = String(activeFilters);
	$('#filters-btn').classList.toggle('sh-active', activeFilters > 0);

	// Header bits
	// Show the budget of the first host that reports one (github.com does; most Enterprise servers don't).
	const rateHost = Object.keys(cfg.hosts).find((h) => rate[h]);
	const gh = rateHost ? rate[rateHost] : undefined;
	const rateEl = $('#rate');
	if (gh) {
		rateEl.innerHTML = `<i class="fa-solid fa-gauge-high"></i>${gh.remaining.toLocaleString()}/${gh.limit.toLocaleString()}`;
		rateEl.title = `${cfg.hosts[rateHost ?? '']?.hostname ?? 'GitHub'} GraphQL budget; resets ${new Date(gh.resetAt).toLocaleTimeString()}`;
		rateEl.classList.toggle('sh-low', gh.remaining < 500);
	}
	const total = [...rows.values()].filter((r) => !r.gone).length;
	const brandSub = ROOT.querySelector('#brand-sub'); // not there with `header: false`
	if (brandSub) {
		brandSub.textContent = lastList
			? `${total} open PRs across ${repoCount()} repos · list checked ${new Date(lastList).toLocaleTimeString()}${S.interval === PAUSED ? ' · auto-refresh paused' : ''}`
			: 'Loading…';
	}

	const errs = Object.entries(hostErrors);
	const banner = $('#banner');
	banner.hidden = !errs.length;
	if (errs.length) {
		banner.innerHTML = `<i class="fa-solid fa-plug-circle-exclamation"></i><div>${errs
			.map(([h, m]) => `<strong>${esc(cfg.hosts[h]?.hostname || 'Dashboard server')}</strong> could not be reached; showing the last known data. <span class="sh-mono">${esc(m.slice(0, 220))}</span>`)
			.join('<br>')}</div>`;
	}

	$('#theme').innerHTML = `<i class="fa-solid ${effectiveTheme() === 'dark' ? 'fa-sun' : 'fa-moon'}"></i>`;
}

// ---------------------------------------------------------------------------
// Fetching: list + per-row detail through a small parallel pool

const queue: Row[] = [];
let active = 0;

function maxAge(row: Row): number {
	// The server can set these per host. Otherwise hosts that report a GraphQL budget (github.com) get a slower floor than unmetered ones.
	const hostCfg = cfg.hosts[row.light.host];
	const hostRate = rate[row.light.host];
	return rowMaxAge({
		floorMs: hostCfg?.rowRefreshFloorMs,
		lowBudgetMs: hostCfg?.rowRefreshLowBudgetMs,
		metered: Boolean(hostRate) || isDotcom(row.light.host),
		lowBudget: hostRate !== undefined && hostRate.remaining < 500,
		intervalMs: S.interval === PAUSED ? PAUSED_ROW_AGE_MS : S.interval,
	});
}

function enqueue(row: Row, { force = false, priority = false }: { force?: boolean; priority?: boolean } = {}): void {
	if (force) row.force = true;
	if (row.fetching || row.queued) return;
	row.queued = true;
	if (priority) queue.unshift(row);
	else queue.push(row);
	setCell(row, 'upd', cellUpdated(row), false);
	pump();
}

function pump(): void {
	while (active < MAX_PARALLEL && queue.length) {
		const row = queue.shift();
		if (!row) break;
		row.queued = false;
		if (!rows.has(row.key)) continue;
		active++;
		void fetchDetail(row).finally(() => {
			active--;
			pump();
		});
	}
}

async function fetchDetail(row: Row): Promise<void> {
	row.fetching = true;
	row.lastTry = Date.now();
	setCell(row, 'upd', cellUpdated(row), false);
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), 60_000);
	const l = row.light;
	const params = new URLSearchParams({ host: l.host, owner: l.owner, repo: l.repo, number: String(l.number), head: l.headRefName, base: l.baseRefName });
	if (row.force) params.set('force', '1');
	row.force = false;
	try {
		const res = await api(`/api/pr?${params}`, { signal: ctrl.signal });
		const body: unknown = await res.json();
		if (res.status === 404) {
			removeRow(row);
			return;
		}
		if (!res.ok) throw new Error(responseError(body) || res.statusText);
		if (!isDetailResponse(body)) throw new Error('Unexpected response from /api/pr');
		if (body.rate) rate[l.host] = body.rate;
		applyDetail(row, body.pr, Date.now());
	} catch (e) {
		row.error = errorName(e) === 'AbortError' ? 'timed out' : errorMessage(e);
	} finally {
		clearTimeout(timer);
		row.fetching = false;
		if (rows.has(row.key)) renderRow(row);
	}
}

/** Puts details on a row. `at` is when they were fetched, so an old copy from the list still gets refreshed. */
function applyDetail(row: Row, d: PrDetail, at: number): void {
	const l = row.light;
	const structural = !row.detail || row.detail.parent?.number !== d.parent?.number || l.baseRefName !== d.baseRefName || l.headRefName !== d.headRefName;
	row.detail = d;
	row.light = { ...l, title: d.title, isDraft: d.isDraft, updatedAt: d.updatedAt, headRefName: d.headRefName, baseRefName: d.baseRefName };
	row.lastFetch = at;
	row.error = null;
	if (d.state === 'MERGED') markMerged(row);
	else if (d.state === 'CLOSED') removeRow(row);
	else if (row.missing >= 2) removeRow(row); // open, but no longer matches any search
	if (structural) scheduleLayout();
	else scheduleChrome();
}

/**
 * Uses the details that came with the list, when they match the row. Returns false when the row still needs /api/pr.
 * `skew` is the browser clock minus the server clock; it moves the server's `fetchedAt` to the browser clock.
 */
function applyListedDetail(row: Row, detail: PrDetail | undefined, skew: number): boolean {
	if (!detail || detail.updatedAt !== row.light.updatedAt) return false;
	const at = Math.min(Date.parse(detail.fetchedAt) + skew, Date.now());
	if (Number.isNaN(at)) return false;
	// A row that loads at the same time already has newer details on the way.
	if (row.fetching || (row.detail && row.lastFetch >= at)) return true;
	applyDetail(row, detail, at);
	renderRow(row);
	return true;
}

let chromePending = false;
function scheduleChrome(): void {
	if (chromePending) return;
	chromePending = true;
	setTimeout(() => {
		chromePending = false;
		// Waiting-on-you and filter membership can change with detail data.
		scheduleLayout();
	}, 150);
}

function markMerged(row: Row): void {
	if (row.gone) return;
	row.gone = true;
	row.leavingVisible = true;
	renderRow(row);
	setTimeout(() => {
		const gel = row.el.root.parentElement;
		if (gel && gel.children.length === 1) gel.classList.add('sh-leaving');
		else row.el.root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 450, fill: 'forwards' });
		setTimeout(() => {
			row.leavingVisible = false;
			rows.delete(row.key);
			scheduleLayout();
		}, 500);
	}, 6000);
}

function removeRow(row: Row): void {
	if (row.gone) return;
	row.gone = true;
	row.leavingVisible = true;
	const gel = row.el.root.parentElement;
	if (gel && gel.children.length === 1) gel.classList.add('sh-leaving');
	else row.el.root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 400, fill: 'forwards' });
	setTimeout(() => {
		row.leavingVisible = false;
		rows.delete(row.key);
		scheduleLayout();
	}, 450);
}

async function refreshList({ force = false }: { force?: boolean } = {}): Promise<void> {
	if (listBusy || !booted) return;
	listBusy = true;
	$('#refresh').classList.add('sh-busy');
	// In "list" mode, Refresh now asks only for the list, not for each row.
	const listOnly = cfg.refresh === 'list';
	try {
		const res = await api(`/api/prs?reviewers=${encodeURIComponent(reviewers().join(','))}`);
		const body: unknown = await res.json();
		const list = isListResponse(body) ? body : null;
		hostErrors = list?.errors || {};
		rate = { ...rate, ...(list?.rate || {}) };
		lastList = Date.now();
		if (!list) throw new Error(responseError(body) || 'Unexpected response from /api/prs');
		const seen = new Set<string>();
		// The server and the browser clocks can differ; listed details carry server times.
		const skew = Date.now() - (Date.parse(list.fetchedAt) || Date.now());
		for (const { detail, ...pr } of list.prs) {
			seen.add(pr.key);
			let row = rows.get(pr.key);
			if (!row) {
				row = createRow(pr);
				rows.set(pr.key, row);
				renderRow(row);
				// In "rows" mode, the age check below still refreshes listed details that are too old.
				if (!applyListedDetail(row, detail, skew) && inScope(row)) enqueue(row, { priority: true });
				continue;
			}
			if (row.gone) continue;
			// In "list" mode, the cached list can be older than details from the row refresh button, so only a newer time counts.
			const changed = listOnly ? Date.parse(pr.updatedAt) > Date.parse(row.light.updatedAt) : pr.updatedAt !== row.light.updatedAt;
			row.light = { ...row.light, ...pr, updatedAt: changed ? pr.updatedAt : row.light.updatedAt };
			row.missing = 0;
			// "list" mode has no age check, so details that stay behind the list (a failed load, a row out of scope) count as changed.
			const behind = listOnly && !!row.detail && row.detail.updatedAt !== row.light.updatedAt;
			// "Refresh now" asks for every row again, except in "list" mode.
			if ((!force || listOnly) && (changed || behind) && applyListedDetail(row, detail, skew)) continue;
			// In "list" mode, a row loads at most once in LIST_ROW_RETRY_MS. A skipped row stays behind and loads on a later tick.
			const due = !listOnly || Date.now() - row.lastTry >= LIST_ROW_RETRY_MS;
			if (((due && (changed || behind)) || (force && !listOnly)) && inScope(row)) enqueue(row, { force: true, priority: changed });
		}
		for (const row of rows.values()) {
			if (row.gone || seen.has(row.key) || hostErrors[row.light.host]) continue;
			const stillWanted =
				row.light.authoredByTeam ||
				row.light.inAllAuthorsRepo ||
				row.light.matchesRepoLabels ||
				row.light.teamRequested ||
				row.light.requestedFor.some((id) => reviewers().includes(id)) ||
				(row.light.assignedTo ?? []).some((id) => reviewers().includes(id));
			if (!stillWanted) {
				removeRow(row); // a review-request toggle was switched off
				continue;
			}
			// Search is eventually consistent: verify directly before removing.
			row.missing++;
			enqueue(row, { force: true, priority: true });
		}
		const now = Date.now();
		for (const row of rows.values()) {
			// In "list" mode, a row with details loads again only when its updatedAt changes, and a failed first load waits LIST_ROW_RETRY_MS.
			const due = !listOnly || now - row.lastTry >= LIST_ROW_RETRY_MS;
			if (!row.gone && inScope(row) && ((!row.detail && due) || (!listOnly && now - row.lastFetch > maxAge(row)))) enqueue(row);
		}
	} catch (e) {
		hostErrors = { server: errorMessage(e) };
	} finally {
		listBusy = false;
		$('#refresh').classList.remove('sh-busy');
		scheduleLayout();
		void refreshHerdr();
		void refreshMerged({ force });
	}
}

// ---------------------------------------------------------------------------
// Shipped: the team's merged PRs. The server sends the widest range; switching ranges filters locally.

const MERGED_REFRESH_MS = 60_000; // the server refreshes its copy once a minute
let merged: MergedPr[] = [];
let mergedError = '';
let mergedBusy = false;
let mergedFetchedAt = 0;

async function refreshMerged({ force = false }: { force?: boolean } = {}): Promise<void> {
	if (!booted || !features.shipped || mergedBusy || (!force && Date.now() - mergedFetchedAt < MERGED_REFRESH_MS)) return;
	mergedBusy = true;
	mergedFetchedAt = Date.now();
	try {
		const res = await api('/api/merged');
		const body: unknown = await res.json();
		if (!isMergedResponse(body)) throw new Error(responseError(body) || 'Unexpected response from /api/merged');
		merged = body.prs;
		mergedError = Object.entries(body.errors)
			.map(([h, e]) => `${cfg.hosts[h]?.hostname ?? h}: ${e.slice(0, 220)}`)
			.join(' · ');
	} catch (e) {
		mergedError = errorMessage(e);
	} finally {
		mergedBusy = false;
		renderShipped();
	}
}

// Follow-ups load only while the section is open, for the PRs in the range shown. The server caches them for 10 minutes.
const FOLLOWUPS_REFRESH_MS = 10 * 60_000;
const FOLLOWUPS_RETRY_MS = 60_000;
const followUps = new Map<string, FollowUp[]>();
/** When each PR's follow-ups may be asked for again. */
const followUpsNextAt = new Map<string, number>();
/** PRs whose last fetch failed, so the filter doesn't wait on them. */
const followUpsFailed = new Set<string>();
let followUpsError = '';

async function fetchFollowUps(keys: string[]): Promise<string[]> {
	try {
		const res = await api(`/api/followups?prs=${encodeURIComponent(keys.join(','))}`);
		const body: unknown = await res.json();
		if (!isFollowUpsResponse(body)) throw new Error(responseError(body) || 'Unexpected response from /api/followups');
		for (const [k, v] of Object.entries(body.followUps)) {
			followUps.set(k, v);
			followUpsFailed.delete(k);
		}
		for (const k of Object.keys(body.errors)) {
			followUpsNextAt.set(k, Date.now() + FOLLOWUPS_RETRY_MS);
			followUpsFailed.add(k);
		}
		return Object.values(body.errors);
	} catch (e) {
		for (const k of keys) {
			followUpsNextAt.set(k, Date.now() + FOLLOWUPS_RETRY_MS);
			followUpsFailed.add(k);
		}
		return [errorMessage(e)];
	}
}

async function refreshFollowUps(list: MergedPr[]): Promise<void> {
	if (!features.followups || !S.shippedOpen) return;
	const now = Date.now();
	const due = list.filter((p) => now >= (followUpsNextAt.get(p.key) ?? 0)).map((p) => p.key);
	if (!due.length) return;
	for (const k of due) followUpsNextAt.set(k, now + FOLLOWUPS_REFRESH_MS); // so a render while this runs doesn't ask again
	// PRs that left the merged list (older than 32 days) are dropped.
	const known = new Set(merged.map((p) => p.key));
	for (const k of followUps.keys()) if (!known.has(k)) followUps.delete(k);
	for (const k of followUpsNextAt.keys()) if (!known.has(k)) followUpsNextAt.delete(k);
	for (const k of followUpsFailed) if (!known.has(k)) followUpsFailed.delete(k);
	const chunks: string[][] = [];
	for (let i = 0; i < due.length; i += FOLLOWUPS_MAX_PRS) chunks.push(due.slice(i, i + FOLLOWUPS_MAX_PRS));
	const errors = (await Promise.all(chunks.map(fetchFollowUps))).flat();
	followUpsError = errors.length ? `Follow-ups: ${errors[0]!.slice(0, 220)}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ''}` : '';
	renderShipped();
}

function followUpsPill(p: MergedPr): string {
	// Asks the code may have done since don't count, so a PR with only those has no pill.
	const n = liveFollowUps(followUps.get(p.key)).length;
	if (!n) return '';
	return `<button class="sh-followups-pill" data-followups="${esc(p.key)}" title="Non-blocking asks left on this PR"><i class="fa-solid fa-list-check"></i> ${n} follow-up${n === 1 ? '' : 's'}</button>`;
}

const NO_APPROVAL_TITLE = 'Merged with no approving review from a person other than the author';

function renderShipped(): void {
	if (!booted || !features.shipped) return;
	const logins = cfg.team.flatMap((m) => Object.values(m.logins));
	const list = mergedInRange(merged, logins, S.mergedRange, new Date());
	const label = MERGED_RANGE_LABELS[S.mergedRange].toLowerCase();
	const needing = needingFollowUp(list, followUps, followUpsFailed);
	// A saved "Needs follow-up" filter stays in storage, but does nothing while the server has no follow-ups.
	const onlyNeeding = features.followups && S.shippedNeedsFollowUp;
	const needN = `${needing.prs.length}${needing.loading ? '+' : ''}`;
	// Follow-ups load once the section has been opened; until then the summary shows only the merged count.
	const known = features.followups && (needing.prs.length > 0 || !needing.loading);
	$('#shipped-count').textContent = `${list.length} ${label}${known && list.length ? ` · ${needN} need${needN === '1' ? 's' : ''} follow-up` : ''}`;
	$('#shipped-range').innerHTML = MERGED_RANGES.map(
		(r) => `<button role="radio" aria-checked="${S.mergedRange === r}" data-merged-range="${r}" title="${esc(MERGED_RANGE_TITLES[r])}">${esc(MERGED_RANGE_LABELS[r])}</button>`
	).join('');
	// Null when the server does not send `approvedByHuman`, or when the list is empty: then there is no chip, no label and no filter.
	const unapproved = withoutApproval(list);
	const noApproval = (p: MergedPr): boolean => p.approvedByHuman === false;
	const onlyNoApproval = unapproved !== null && S.shippedNoApproval;
	const followUpsChip = !features.followups ? '' : `<button class="sh-chip-btn ${S.shippedNeedsFollowUp ? 'sh-on' : ''}" data-shipped-followups title="Show only merged PRs that left follow-ups behind"><i class="fa-solid fa-list-check"></i>Needs follow-up <span class="sh-count">${needN}</span></button>`;
	const noApprovalChip = unapproved === null ? '' : `<button class="sh-chip-btn ${S.shippedNoApproval ? 'sh-on' : ''}" data-shipped-no-approval title="${NO_APPROVAL_TITLE}: show only those"><i class="fa-regular fa-circle"></i>No approval <span class="sh-count">${unapproved.length}</span></button>`;
	$('#shipped-filter').innerHTML = followUpsChip + noApprovalChip;
	const shown = (onlyNeeding ? needing.prs : list).filter((p) => !onlyNoApproval || noApproval(p));

	const people = countByAuthor(shown, displayName).map(([n, c]) => `${esc(n)} <b>${c}</b>`).join(' · ');
	const errorLine = [mergedError, followUpsError]
		.filter(Boolean)
		.map((e) => `<span class="sh-shipped-error"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(e)}</span>`)
		.join('');
	let empty = `Nothing merged ${label}.`;
	if (list.length && onlyNeeding && (needing.loading || !needing.prs.length)) empty = needing.loading ? 'Loading follow-ups…' : `Nothing merged ${label} needs a follow-up.`;
	else if (list.length && onlyNoApproval) empty = onlyNeeding ? `Nothing merged ${label} with no approval needs a follow-up.` : `Everything merged ${label} has an approval.`;
	$('#shipped-people').innerHTML = (shown.length ? `<span title="Pull requests in the list below, counted by author">${people}</span>` : empty) + errorLine;

	const day: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' };
	$('#shipped-list').innerHTML = shown
		.map((p) => {
			const when = p.mergedAt ? new Date(p.mergedAt) : null;
			return `<li>
				${avatar(p.author, p.host)}
				<a href="${esc(p.url)}" target="_blank" rel="noopener" title="${esc(p.title)}">${esc(p.title)}</a>
				${followUpsPill(p)}
				${noApproval(p) ? `<span class="sh-no-approval-pill" title="${NO_APPROVAL_TITLE}${p.mergedBy ? ` · Merged by ${esc(displayName(p.mergedBy))}` : ''}">no approval</span>` : ''}
				<span class="sh-ref" title="${esc(cfg.hosts[p.host]?.hostname)}/${esc(p.owner)}/${esc(p.repo)}">${esc(repoShort(p.host, p.owner, p.repo))}#${p.number}</span>
				<time datetime="${esc(p.mergedAt)}" title="${esc(when?.toLocaleString())}">${esc(when?.toLocaleDateString(undefined, day))}</time>
			</li>`;
		})
		.join('');
	void refreshFollowUps(list);
}

// ---------------------------------------------------------------------------
// herdr: link terminal panes to PRs (only when herdr is installed and running)

let herdrLinks: Record<string, PaneLink[]> = {};
let herdrBusy = false;

async function refreshHerdr(): Promise<void> {
	if (!features.herdr || herdrBusy || !cfg) return;
	herdrBusy = true;
	try {
		const prs: PaneMatchPr[] = [...rows.values()]
			.filter((r) => !r.gone)
			.map(({ light: l }) => ({ key: l.key, host: l.host, owner: l.owner, repo: l.repo, number: l.number, url: l.url, headRefName: l.headRefName }));
		const res = await api('/api/herdr/links', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prs }) });
		const body: unknown = await res.json();
		const next = res.ok && isRecord(body) && body.available === true && isRecord(body.links) ? (body.links as Record<string, PaneLink[]>) : {};
		if (JSON.stringify(next) !== JSON.stringify(herdrLinks)) {
			herdrLinks = next;
			scheduleLayout();
		}
	} catch {
		/* herdr links are optional; keep the last ones */
	} finally {
		herdrBusy = false;
	}
}

const HERDR_SIGNAL_TEXT: Record<PaneSignal, { icon: string; text: string }> = {
	tag: { icon: 'fa-solid fa-tag', text: 'tagged with this PR' },
	transcript: { icon: 'fa-regular fa-comments', text: 'running an agent that has been discussing this PR' },
	branch: { icon: 'fa-solid fa-code-branch', text: "checked out on this PR's branch" },
};

function herdrChips(row: Row): string[] {
	const links = herdrLinks[row.key] ?? [];
	if (!links.length) return [];
	const chips = links.slice(0, 2).map((p) => {
		const status = p.agentStatus && p.agent ? p.agentStatus : 'shell';
		const where = p.workspaceLabel || p.workspaceId;
		const best = p.signals[0] ?? 'branch';
		const g = p.git;
		const gitBits = [
			g && g.dirty ? `<span class="sh-hd-git" title="${g.dirty} uncommitted change${g.dirty === 1 ? '' : 's'}"><i class="fa-solid fa-pen"></i>${g.dirty}</span>` : '',
			g && g.unpushed ? `<span class="sh-hd-git" title="${g.unpushed} unpushed commit${g.unpushed === 1 ? '' : 's'}"><i class="fa-solid fa-arrow-up"></i>${g.unpushed}</span>` : '',
		].join('');
		const changed = p.lastChangeAt ? `; changed ${relTime(new Date(p.lastChangeAt).toISOString())}` : '';
		const title = [
			`${p.title || where} (${p.agent ? `${p.agent} ${p.agentStatus ?? ''}`.trim() : 'shell'})`,
			`Linked because the pane is ${p.signals.map((s) => HERDR_SIGNAL_TEXT[s].text).join(', and ')}`,
			g ? `Branch ${g.branch}${g.worktree ? ' (worktree)' : ''}: ${g.dirty} uncommitted, ${g.unpushed ?? '?'} unpushed` : '',
			`Click to focus pane ${p.paneId} in herdr${changed}`,
		]
			.filter(Boolean)
			.join('\n');
		return `<button class="sh-herdr-chip sh-st-${esc(status)}" data-herdr-pane="${esc(p.paneId)}" title="${esc(title)}"><span class="sh-hd-dot"></span><i class="fa-solid fa-terminal"></i>${esc(where)}<i class="sh-hd-sig ${HERDR_SIGNAL_TEXT[best].icon}"></i>${gitBits}</button>`;
	});
	if (links.length > 2) {
		chips.push(`<span class="sh-assoc" title="${esc(links.slice(2).map((p) => p.workspaceLabel || p.paneId).join(', '))}">+${links.length - 2} panes</span>`);
	}
	return chips;
}

async function focusHerdrPane(button: HTMLElement, paneId: string): Promise<void> {
	button.classList.remove('sh-hd-ok', 'sh-hd-fail');
	try {
		const res = await api('/api/herdr/focus', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paneId }) });
		button.classList.add(res.ok ? 'sh-hd-ok' : 'sh-hd-fail');
		if (!res.ok) button.title = `Could not focus the pane: ${(await res.json().catch(() => ({ error: res.statusText }))).error}`;
	} catch (e) {
		button.classList.add('sh-hd-fail');
		button.title = `Could not focus the pane: ${errorMessage(e)}`;
	}
	setTimeout(() => button.classList.remove('sh-hd-ok', 'sh-hd-fail'), 1500);
}

// ---------------------------------------------------------------------------
// Ticking

function schedule(): void {
	clearTimeout(tickTimer);
	const bar = $('#tick');
	bar.style.animation = 'none';
	// Paused: no next check, so the bar under the header stays empty.
	if (S.interval === PAUSED) return;
	tickTimer = setTimeout(tick, S.interval);
	void bar.offsetWidth;
	bar.style.animation = `shepherd-tick ${S.interval}ms linear forwards`;
}

function tick(): void {
	schedule();
	if (document.hidden) return; // save the API budget while the tab is in the background
	void refreshList();
}

function refreshNow(): void {
	schedule();
	void refreshList({ force: true });
}

document.addEventListener('visibilitychange', () => {
	if (S.interval !== PAUSED && !document.hidden && lastList && Date.now() - lastList > S.interval) tick();
});

// ---------------------------------------------------------------------------
// Theme

function effectiveTheme(): Theme {
	if (EMBED.theme === 'host') {
		const host = ROOT.dataset.theme;
		if (host === 'dark' || host === 'light') return host;
		return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
	}
	return S.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
}
// The theme applies to the mount element. On the standalone page, it also applies to <html>, for the page color.
// With `theme: 'host'`, the host page sets `data-theme` on the mount element, so the client leaves it alone.
function applyTheme(): void {
	if (EMBED.theme === 'host') return;
	const els = document.documentElement.classList.contains('shepherd-page') ? [ROOT, document.documentElement] : [ROOT];
	for (const el of els) {
		if (S.theme) el.dataset.theme = S.theme;
		else delete el.dataset.theme;
	}
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => renderChrome());

// ---------------------------------------------------------------------------
// Popover for AI-review findings

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

/** The last two parts of a file path, with the line. */
function findingPath(path: string | null, line: number | null): string {
	return path ? `<span class="sh-f-path" title="${esc(path)}${line ? `:${line}` : ''}">${esc(path.split('/').slice(-2).join('/'))}${line ? `:${line}` : ''}</span>` : '';
}

function openBotPopover(btn: HTMLElement, row: Row): void {
	const b = row.detail?.bot;
	if (!b) return;
	const pop = $('#popover');
	const items = [...b.findings]
		.sort((x, y) => SEVERITY_ORDER[x.severity] - SEVERITY_ORDER[y.severity])
		.map(
			(f: BotFinding) => `<a class="sh-finding" href="${esc(f.url)}" target="_blank" rel="noopener" title="Open this thread">
				<div class="sh-f-title">${esc(f.title)}</div>
				<div class="sh-f-meta">
					<span class="sh-sev-tag sh-${esc(f.severity)}" title="Severity">${esc(f.severity)}</span>
					<span class="sh-sev-tag" title="Kind of finding">${esc(f.kind)}</span>
					${f.outdated ? '<span class="sh-sev-tag" title="The code changed since this comment">outdated</span>' : ''}
					${findingPath(f.path, f.line)}
				</div>
			</a>`
		)
		.join('');
	pop.innerHTML = `<h3><i class="fa-solid fa-robot"></i> ${b.open} unresolved ${esc(cfg.aiReviewLabel)} thread${b.open === 1 ? '' : 's'} · #${row.light.number}</h3>${items}`;
	placePopover(pop, btn, row.key);
}

/** Shows the popover under `btn` (or above it when there is no room). `key` lets a second click close it. */
function placePopover(pop: HTMLElement, btn: HTMLElement, key: string): void {
	pop.hidden = false;
	const r = btn.getBoundingClientRect();
	const w = pop.offsetWidth;
	const h = pop.offsetHeight;
	const left = Math.min(r.left, window.innerWidth - w - 16);
	let top = r.bottom + 6;
	if (top + h > window.innerHeight - 16) top = Math.max(16, r.top - h - 6);
	pop.style.left = `${Math.max(16, left)}px`;
	pop.style.top = `${top}px`;
	pop.dataset.key = key;
}
function openFollowUpsPopover(btn: HTMLElement, key: string): void {
	const all = followUps.get(key) ?? [];
	const live = liveFollowUps(all);
	const maybeDone = all.filter((f) => f.stale);
	const pr = merged.find((p) => p.key === key);
	if (!live.length || !pr) return;
	const pop = $('#popover');
	const item = (f: FollowUp) => `<a class="sh-finding${f.stale ? ' sh-maybe-done' : ''}" href="${esc(f.url)}" target="_blank" rel="noopener" title="Open where this was asked">
				<div class="sh-f-title">${esc(f.text)}</div>
				<div class="sh-f-meta">
					${avatar(f.author, pr.host)}<span>${esc(displayName(f.author))}</span>
					<span class="sh-sev-tag" title="Where this was asked">${esc(f.source)}</span>
					${findingPath(f.path, f.line)}
				</div>
			</a>`;
	const rest = maybeDone.length
		? `<h4 title="Written before the last commit, or in an outdated thread, so not counted">May be done: the code changed after ${maybeDone.length === 1 ? 'this' : `these ${maybeDone.length}`}</h4>${maybeDone.map(item).join('')}`
		: '';
	pop.innerHTML = `<h3><i class="fa-solid fa-list-check"></i> ${live.length} follow-up${live.length === 1 ? '' : 's'} · #${pr.number}</h3>${live.map(item).join('')}${rest}`;
	placePopover(pop, btn, `followups:${key}`);
}

function closePopover(): void {
	$('#popover').hidden = true;
}

// ---------------------------------------------------------------------------
// Events

function toggleIn(list: string[], v: string): void {
	const i = list.indexOf(v);
	if (i === -1) list.push(v);
	else list.splice(i, 1);
}

document.addEventListener('click', (e) => {
	const target = e.target;
	if (!(target instanceof Element)) return;
	const hit = target.closest('button, a');
	const t = hit instanceof HTMLElement ? hit : null;
	if (!target.closest('#popover') && !target.closest('[data-bot], [data-followups]')) closePopover();
	if (!t || !ROOT.contains(t)) return; // a click on the host page
	const ds = t.dataset;
	if (ds.bot) {
		const row = rows.get(ds.bot);
		const pop = $('#popover');
		if (!pop.hidden && pop.dataset.key === ds.bot) {
			closePopover();
			return;
		}
		if (row?.detail?.bot) openBotPopover(t, row);
		return;
	}
	if (ds.followups) {
		const pop = $('#popover');
		if (!pop.hidden && pop.dataset.key === `followups:${ds.followups}`) closePopover();
		else openFollowUpsPopover(t, ds.followups);
		return;
	}
	if (ds.copy) {
		void copyPrUrls(t, ds.copy, e.metaKey || e.ctrlKey);
		return;
	}
	if (ds.refresh) {
		const row = rows.get(ds.refresh);
		if (row) enqueue(row, { force: true, priority: true });
		return;
	}
	if (ds.herdrPane) {
		void focusHerdrPane(t, ds.herdrPane);
		return;
	}
	if ('shippedFollowups' in ds) {
		S.shippedNeedsFollowUp = !S.shippedNeedsFollowUp;
		save();
		renderShipped();
		return;
	}
	if ('shippedNoApproval' in ds) {
		S.shippedNoApproval = !S.shippedNoApproval;
		save();
		renderShipped();
		return;
	}
	if (ds.mergedRange) {
		if (isMergedRange(ds.mergedRange)) S.mergedRange = ds.mergedRange;
		save();
		renderShipped();
		return;
	}
	if ('tile' in ds) {
		const tile = ds.tile;
		S.tile = tile && isTileId(tile) && S.tile !== tile ? tile : null;
	} else if (ds.person) {
		toggleIn(S.people, ds.person);
	} else if (ds.wait) {
		toggleIn(S.waitingOn, ds.wait);
	} else if (ds.bell) {
		toggleIn((S.reviewers ??= []), ds.bell);
		save();
		void refreshList();
		return;
	} else if (ds.labelRepo) {
		S.repos = [];
		S.labelRepo = S.labelRepo === ds.labelRepo ? null : ds.labelRepo;
	} else if (ds.repo) {
		S.labelRepo = null;
		toggleIn(S.repos, ds.repo);
	} else if (ds.toggle === 'drafts' || ds.toggle === 'dormant' || ds.toggle === 'onlyApproved' || ds.toggle === 'onlyPartial') {
		S[ds.toggle] = !S[ds.toggle];
		// Newly in-scope rows (e.g. dormant ones) need their details.
		for (const row of rows.values()) if (inScope(row) && !row.detail) enqueue(row);
	} else return;
	save();
	scheduleLayout();
});

// On macOS, Ctrl+click opens the context menu instead of firing a click, so catch it here.
document.addEventListener('contextmenu', (e) => {
	if (!e.ctrlKey || !(e.target instanceof Element)) return;
	const button = e.target.closest<HTMLElement>('[data-copy]');
	if (!button?.dataset.copy || !ROOT.contains(button)) return;
	e.preventDefault();
	void copyPrUrls(button, button.dataset.copy, true);
});

document.addEventListener('keydown', (e) => {
	if (e.key === 'Escape') closePopover();
	// Ignore the keys in all editable elements, also the ones on a host page (a select or a contenteditable editor).
	const t = e.target;
	if (!(t instanceof Element) || t.matches('input, textarea, select') || (t instanceof HTMLElement && t.isContentEditable)) return;
	if (e.metaKey || e.ctrlKey || e.altKey) return;
	if (e.key === 'r') refreshNow();
	if (e.key === '/') {
		e.preventDefault();
		$<HTMLInputElement>('#q').focus();
	}
});
window.addEventListener('scroll', closePopover, { passive: true });

$('#refresh').addEventListener('click', refreshNow);
$<HTMLDetailsElement>('#shipped').open = S.shippedOpen;
$('#shipped').addEventListener('toggle', () => {
	S.shippedOpen = $<HTMLDetailsElement>('#shipped').open;
	save();
	renderShipped(); // loads follow-ups on open
});
// Only visible on narrow screens, where the chip groups start collapsed.
$('#filters-btn').addEventListener('click', () => {
	const open = $('#filters').classList.toggle('sh-open');
	$('#filters-btn').setAttribute('aria-expanded', String(open));
});
$('#theme').addEventListener('click', () => {
	S.theme = effectiveTheme() === 'dark' ? 'light' : 'dark';
	applyTheme();
	save();
	renderChrome();
});
const qInput = $<HTMLInputElement>('#q');
qInput.value = S.q;
qInput.addEventListener('input', () => {
	S.q = qInput.value.trim();
	save();
	scheduleLayout();
});

function renderSort(): void {
	$('#sort').innerHTML = SORT_ORDERS.map(
		(o) => `<button role="radio" aria-checked="${S.sort === o.id}" data-sort="${o.id}" title="${esc(o.title)}">${esc(o.label)}</button>`
	).join('');
}
$('#sort').addEventListener('click', (e) => {
	const target = e.target;
	if (!(target instanceof Element)) return;
	const b = target.closest('[data-sort]');
	if (!(b instanceof HTMLElement)) return;
	S.sort = b.dataset.sort === 'newest' ? 'newest' : 'review';
	save();
	renderSort();
	scheduleLayout();
});

function renderIntervals(): void {
	$('#interval').innerHTML = INTERVALS.map((i) =>
		i.ms === PAUSED
			? `<button role="radio" aria-checked="${S.interval === i.ms}" data-interval="${i.ms}" aria-label="Pause" title="Pause the automatic refresh. The refresh button still checks the list."><i class="fa-solid fa-pause"></i></button>`
			: `<button role="radio" aria-checked="${S.interval === i.ms}" data-interval="${i.ms}" title="Refresh every ${i.label}">${i.label}</button>`
	).join('');
}
$('#interval').addEventListener('click', (e) => {
	const target = e.target;
	if (!(target instanceof Element)) return;
	const b = target.closest('[data-interval]');
	if (!(b instanceof HTMLElement)) return;
	const wasPaused = S.interval === PAUSED;
	S.interval = Number(b.dataset.interval);
	save();
	renderIntervals();
	renderChrome();
	// Leaving pause checks at once if the list is already older than the new interval.
	if (wasPaused && S.interval !== PAUSED && lastList && Date.now() - lastList > S.interval) tick();
	else schedule();
});

// Keep relative times fresh without refetching.
setInterval(() => {
	for (const r of rows.values()) setCell(r, 'upd', cellUpdated(r), false);
}, 20_000);

// ---------------------------------------------------------------------------
// Boot

let settingsPanel: { open(): Promise<void> } | undefined;

/** True for a link that is safe to put in an href: http, https, or a path on this site. Never `javascript:`. */
function safeLink(url: string | undefined): url is string {
	if (!url) return false;
	try {
		return ['http:', 'https:'].includes(new URL(url, location.href).protocol);
	} catch {
		return false;
	}
}

/**
 * Whose dashboard this is. A team or member view says so, links to the viewer's own dashboard, and has no
 * settings button: the viewer's personal settings do not apply there.
 */
function renderView(): void {
	const personal = cfg.mode === 'personal';
	const note = $('#view-note');
	note.hidden = personal;
	if (!personal) {
		saveDisplayOnly = true;
		resetFilters();
		const whose = cfg.viewLabel || (cfg.mode === 'team' ? 'a team' : 'one person');
		const back = safeLink(cfg.personalUrl) ? ` <a href="${esc(cfg.personalUrl)}">Your dashboard</a>` : '';
		note.innerHTML = `<i class="fa-solid fa-${cfg.mode === 'team' ? 'users' : 'user'}"></i> Viewing ${esc(whose)}'s dashboard.${back}`;
		note.title = 'Your own settings do not apply here.';
	}
	const button = $('#settings-btn');
	button.hidden = !(personal && features.settings);
	if (!button.hidden && !settingsPanel) {
		settingsPanel = createSettingsPanel({ root: ROOT, api, onSaved: () => setTimeout(() => location.reload(), 600), seenRepos: () => (anyRepoMode() ? rowsUnlisted() : []) });
		button.addEventListener('click', () => void settingsPanel!.open());
	}
}

/** Shows why the dashboard did not start. `html` must be escaped already. */
function bootBanner(icon: string, html: string): void {
	const banner = $('#banner');
	banner.hidden = false;
	banner.innerHTML = `<i class="${icon}"></i><div>${html}</div>`;
}

void (async function boot(): Promise<void> {
	applyTheme();
	// The host shows its gate (for example, the viewer must connect GitHub first): nothing loads until it is gone.
	if (EMBED.gate !== undefined) return;
	let res: Response;
	try {
		res = await api('/api/config');
	} catch (e) {
		bootBanner('fa-solid fa-plug-circle-exclamation', `<strong>The dashboard could not reach /api/config.</strong> ${esc(errorMessage(e))}`);
		return;
	}
	if (res.status === 401) {
		bootBanner(
			'fa-solid fa-lock',
			!EMBEDDED
				? 'This server needs a token. Open the dashboard link it printed at startup (the one ending in #token=…).'
				: '<strong>The API did not accept this request</strong> (HTTP 401). Sign in to this site again, or ask its admin.',
		);
		return;
	}
	const config: unknown = await res.json().catch(() => undefined);
	// A failed request is not a version problem: show its status and error instead.
	if (!res.ok || config === undefined) {
		const detail = responseError(config) || (res.ok ? 'The response is not JSON.' : res.statusText || 'The request failed.');
		bootBanner('fa-solid fa-triangle-exclamation', `<strong>The dashboard could not load /api/config</strong> (HTTP ${res.status}). ${esc(detail)}`);
		return;
	}
	// Stop before any row renders: a server with another API version can send shapes this client misreads.
	const versionProblem = apiVersionProblem(config);
	if (versionProblem) {
		bootBanner('fa-solid fa-code-compare', `<strong>The dashboard cannot read this server.</strong> ${esc(versionProblem)}`);
		const brandSub = ROOT.querySelector('#brand-sub'); // not there with `header: false`
		if (brandSub) brandSub.textContent = 'API version mismatch';
		return;
	}
	if (!isPublicConfig(config)) {
		bootBanner('fa-solid fa-triangle-exclamation', '<strong>The dashboard could not read /api/config.</strong> The response does not have the fields of a Shepherd config.');
		return;
	}
	cfg = config;
	booted = true;
	// isPublicConfig() checks only the top level. A config that is wrong deeper down, or any other error
	// in the first render, stops here with the banner.
	try {
		features = resolveFeatures(cfg.features);
		$('#shipped').hidden = !features.shipped;
		for (const m of cfg.team) {
			for (const login of Object.values(m.logins)) memberByLogin.set(login.toLowerCase(), m);
		}
		$('#ai-review-label').textContent = cfg.aiReviewLabel;
		renderView();
		if (S.labelRepo && !cfg.repos.some((r) => r.labels?.length && repoKey(r) === S.labelRepo)) {
			S.labelRepo = null;
			save();
		}
		if (!Array.isArray(S.reviewers)) S.reviewers = [cfg.me];
		if (!INTERVALS.some((i) => i.ms === S.interval)) S.interval = DEFAULT_INTERVAL_MS;
		renderIntervals();
		renderSort();
		renderShipped();
		layout();
	} catch (e) {
		booted = false;
		bootBanner('fa-solid fa-triangle-exclamation', `<strong>The dashboard could not start.</strong> ${esc(errorMessage(e))}`);
		return;
	}
	schedule();
	void refreshMerged();
	await refreshList();
})();
