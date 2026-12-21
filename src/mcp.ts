// MCP (Model Context Protocol) endpoint for the Shepherd dashboard.
// Streamable HTTP transport, stateless: POST /mcp with JSON-RPC, answered with application/json.
// It reuses the dashboard's gh runner and caches, so agents and the page share one budget.

import { baseAgeHours, baseTooOld } from './base-age.ts';
import { liveFollowUps } from './followups.ts';
import type { HerdrService } from './herdr.ts';
import { countByAuthor, isMergedRange, MERGED_RANGES, mergedInRange, rangeBounds } from './merged.ts';
import { DORMANT_MS, type PrService } from './prs.ts';
import { PUSH_POLICIES, PUSH_POLICY_INSTRUCTIONS, PUSH_POLICY_RULE, resolvePushPolicy } from './push-policy.ts';
import { anyRepoOrgs, inScope, listedRepo, searchHostKeys } from './repo-scope.ts';
import { reviewBot } from './review-bot.ts';
import type { Config, FollowUp, LightPr, MergedPr, PrDetail, TeamMember } from './types.ts';
import { changesRequestedPending, WAIT_REASONS, waitReasons, type WaitReason } from './waiting.ts';

/** A repo that a tool filters on. `host` is null when the repo is in scope on more than one host. */
interface RepoFilter {
	host: string | null;
	owner: string;
	name: string;
}

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
const DETAIL_MAX_AGE_MS = 60_000; // agents get data at most a minute old
const MAX_BODY_BYTES = 1_000_000;

// ---------------------------------------------------------------------------
// JSON-RPC types

type JsonRpcId = string | number;

interface JsonRpcRequest {
	jsonrpc: '2.0';
	id?: JsonRpcId | null;
	method: string;
	params?: Record<string, unknown>;
}

type JsonRpcResponse =
	| { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
	| { jsonrpc: '2.0'; id: JsonRpcId | null; error: { code: number; message: string } };

type Args = Record<string, unknown>;

interface Tool {
	name: string;
	title: string;
	description: string;
	inputSchema: Record<string, unknown>;
	annotations: { readOnlyHint: boolean; openWorldHint: boolean };
	run(args: Args): Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Argument readers: tool arguments come from agents and are untrusted.

function str(args: Args, name: string): string | undefined {
	const v = args[name];
	if (v === undefined || v === null || v === '') return undefined;
	if (typeof v !== 'string') throw new Error(`\`${name}\` must be a string`);
	return v;
}

function bool(args: Args, name: string): boolean | undefined {
	const v = args[name];
	if (v === undefined || v === null) return undefined;
	if (typeof v !== 'boolean') throw new Error(`\`${name}\` must be true or false`);
	return v;
}

function int(args: Args, name: string): number | undefined {
	const v = args[name];
	if (v === undefined || v === null || v === '') return undefined;
	const n = typeof v === 'string' ? Number(v) : v;
	if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) throw new Error(`\`${name}\` must be a positive integer`);
	return n;
}

/** A list of wait reasons; undefined when not given. An empty list counts as not given. */
function reasons(args: Args, name: string): WaitReason[] | undefined {
	const v = args[name];
	if (v === undefined || v === null) return undefined;
	const known: readonly unknown[] = WAIT_REASONS;
	if (!Array.isArray(v) || v.some((r) => !known.includes(r))) {
		throw new Error(`\`${name}\` must be a list of ${WAIT_REASONS.map((r) => `"${r}"`).join(', ')}`);
	}
	return v.length ? (v as WaitReason[]) : undefined;
}

function isRequest(msg: unknown): msg is JsonRpcRequest {
	return typeof msg === 'object' && msg !== null && (msg as JsonRpcRequest).jsonrpc === '2.0' && typeof (msg as JsonRpcRequest).method === 'string';
}

// ---------------------------------------------------------------------------

export function createMcpHandler(config: Config, prs: PrService, herdr: HerdrService): (req: Request) => Promise<Response> {
	const team = config.team;
	const me = team.find((m) => m.id === config.me)!; // loadConfig guarantees it

	// ---- lookups ----

	function findMember(who: string): TeamMember | null {
		const w = who.trim().toLowerCase().replace(/^@/, '');
		if (['me', 'self', 'i', 'you'].includes(w)) return me;
		return (
			team.find((m) => [m.id, m.short, m.name, ...Object.values(m.logins)].some((v) => v.toLowerCase() === w)) ??
			team.find((m) => m.name.toLowerCase().split(/\s+/).includes(w)) ??
			null
		);
	}

	function requireMember(who: string): TeamMember {
		const m = findMember(who);
		if (!m) throw new Error(`Unknown person "${who}". Known: ${team.map((t) => `${t.id} (${t.name})`).join(', ')}`);
		return m;
	}

	/**
	 * A listed repo by short name, name or owner/name. On a host set to any repo, `owner/name` also names a repo that is
	 * not listed; `host` is then null when more than one such host has that owner in scope.
	 */
	function findRepo(repo: string): RepoFilter {
		// Matched without case; an unlisted repo keeps the case it was given, so its PR key is the one the list uses.
		const given = repo.trim().replace(/^https?:\/\/[^/]+\//, '');
		const r = given.toLowerCase();
		const hit = config.repos.find((x) => [x.short, x.name, `${x.owner}/${x.name}`].some((v) => v.toLowerCase() === r));
		if (hit) return { host: hit.host, owner: hit.owner, name: hit.name };
		const m = /^([\w.-]+)\/([\w.-]+)$/.exec(given);
		const hosts = m ? searchHostKeys(config).filter((h) => anyRepoOrgs(config, h) !== null && inScope(config, h, m[1]!, m[2]!)) : [];
		if (m && hosts.length) return { host: hosts.length === 1 ? hosts[0]! : null, owner: m[1]!, name: m[2]! };
		const anyNote = anyRepoHosts.length ? ` On ${anyRepoHosts.map(hostname).join(', ')}, give any repo in scope as owner/name.` : '';
		const known = config.repos.length ? ` Known: ${config.repos.map((x) => `${x.short} (${x.owner}/${x.name})`).join(', ')}.` : ' No repos are listed.';
		throw new Error(`Unknown repo "${repo}".${known}${anyNote}`);
	}
	const inRepo = (p: { host: string; owner: string; repo: string }, f: RepoFilter): boolean =>
		(f.host === null || p.host === f.host) && p.owner.toLowerCase() === f.owner.toLowerCase() && p.repo.toLowerCase() === f.name.toLowerCase();

	function parsePrUrl(url: string): { host: string; owner: string; repo: string; number: number } | null {
		const m = url.match(/https?:\/\/([\w.-]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/);
		if (!m) return null;
		const host = Object.entries(config.hosts).find(([, h]) => h.hostname === m[1])?.[0];
		return host ? { host, owner: m[2]!, repo: m[3]!, number: Number(m[4]) } : null;
	}

	const nameOf = (login: string): string => {
		const l = login.toLowerCase();
		const m = team.find((t) => Object.values(t.logins).some((x) => x.toLowerCase() === l));
		return m ? `${m.short === 'You' ? m.name : m.short} (${login})` : login;
	};
	const repoShort = (host: string, owner: string, name: string): string => listedRepo(config, host, owner, name)?.short ?? name;
	const linearUrl = (key: string) => (config.linear ? `https://linear.app/${config.linear.workspace}/issue/${key}` : null);
	const reviewLabel = config.aiReviewLabel || 'AI review';
	const exampleMember = team.find((m) => m.id !== config.me)?.id ?? me.id;
	const exampleRepos = config.repos.slice(0, 2).map((r) => `"${r.short}"`).join(', ') || '"example-org/repo"';
	const anyRepoHosts = searchHostKeys(config).filter((h) => anyRepoOrgs(config, h) !== null);
	// How the tool descriptions name the repos that the dashboard searches.
	const scopeText = anyRepoHosts.length ? 'the tracked repos (and any repo in scope on hosts set to any repo; see the team tool)' : 'the tracked repos';
	const hostname = (hostKey: string) => config.hosts[hostKey]?.hostname ?? hostKey;

	// ---- shaping ----

	/** How changes to this PR's branch should arrive, with the instruction an agent should follow before changing it. */
	const pushPolicyOf = (p: { host: string; owner: string; repo: string; author: { login: string }; fork: string | null }) =>
		resolvePushPolicy(config, { host: p.host, owner: p.owner, repo: p.repo, author: p.author.login, fork: p.fork });

	function summarize(d: PrDetail, { findings = false } = {}) {
		const baseHours = baseAgeHours(d.baseAge);
		return {
			ref: `${repoShort(d.host, d.owner, d.repo)}#${d.number}`,
			repo: `${d.owner}/${d.repo}`,
			host: hostname(d.host),
			number: d.number,
			url: d.url,
			title: d.title,
			state: d.state,
			draft: d.isDraft,
			author: nameOf(d.author.login),
			pushPolicy: pushPolicyOf(d),
			created: d.createdAt,
			updated: d.updatedAt,
			// A branch in a fork shows as "owner:branch", so it can't be mistaken for a branch of the same name in this repo.
			branch: `${d.fork ? `${d.fork}:` : ''}${d.headRefName} -> ${d.baseRefName}`,
			linear: d.linear.map((key) => ({ key, url: linearUrl(key) })),
			stackedOn: d.parent ? { number: d.parent.number, url: d.parent.url, title: d.parent.title } : null,
			stackedOnThis: d.stackedOnThis.map((p) => ({ number: p.number, url: p.url, title: p.title })),
			waitingOnReviewFrom: {
				people: d.requested.users.map((u) => nameOf(u.login)),
				teams: d.requested.teams.map((t) => t.slug),
				// The requested teams that are in the host's reviewTeams, as "org/team" to match the team tool and config.
				reviewTeams: d.requested.teams.filter((t) => t.reviewTeam).map((t) => t.combinedSlug),
			},
			// A review team is requested on an open, non-draft PR: it waits on the team, as the review queue counts it.
			reviewTeamRequested: d.state === 'OPEN' && !d.isDraft && d.requested.teams.some((t) => t.reviewTeam),
			approvedBy: d.reviews.filter((r) => r.state === 'APPROVED').map((r) => nameOf(r.login)),
			changesRequestedBy: d.reviews.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => nameOf(r.login)),
			reviewDecision: d.reviewDecision,
			waitingOnAuthor: changesRequestedPending(d),
			aiReview: d.bot
				? {
						bot: d.bot.login,
						unresolved: d.bot.open,
						fix: d.bot.blocking,
						minor: d.bot.open - d.bot.blocking,
						onOutdatedCode: d.bot.outdated,
						current: d.bot.current,
						reviewedAt: d.bot.reviewedAt,
						headCommitAt: d.lastCommitAt,
					}
				: null,
			participants: d.participants.map((p) => ({ who: nameOf(p.login), lastActive: p.lastActive })),
			lastActivity: d.lastActivity
				? {
						who: nameOf(d.lastActivity.login),
						at: d.lastActivity.at,
						kind: d.lastActivity.kind,
						isAuthor: d.lastActivity.login === d.author.login,
						isMe: Object.values(me.logins).includes(d.lastActivity.login),
					}
				: null,
			checks: d.checks,
			mergeConflicts: d.mergeable === 'CONFLICTING',
			// Hours since the commit this PR branched from; null when merged, closed or unknown (not fresh).
			baseAgeHours: baseHours === null ? null : Math.round(baseHours * 10) / 10,
			...(d.baseAge?.limitHours != null ? { baseTooOld: baseTooOld(d.baseAge) } : {}),
			...(d.baseAge ? { baseBehindBy: d.baseAge.behindBy } : {}),
			...(d.baseAge?.error ? { baseAgeError: d.baseAge.error } : {}),
			size: d.size,
			relatedPrs: d.refs.map((r) => r.url),
			...(findings && d.bot
				? {
						aiReviewFindings: d.bot.findings.map((f) => ({
							title: f.title,
							severity: f.severity,
							kind: f.kind,
							category: f.category,
							outdated: f.outdated,
							file: f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : null,
							url: f.url,
						})),
					}
				: {}),
		};
	}
	type Summary = ReturnType<typeof summarize>;

	function lightSummary(p: LightPr, error: string) {
		return {
			ref: `${repoShort(p.host, p.owner, p.repo)}#${p.number}`,
			url: p.url,
			title: p.title,
			author: nameOf(p.author.login),
			pushPolicy: pushPolicyOf(p),
			updated: p.updatedAt,
			error: `details unavailable: ${error}`,
		};
	}

	async function details(list: LightPr[]): Promise<(Summary | ReturnType<typeof lightSummary>)[]> {
		const settled = await Promise.allSettled(
			prs.getDetails(
				list.map((p) => ({
					host: p.host,
					owner: p.owner,
					repo: p.repo,
					number: p.number,
					head: p.headRefName,
					base: p.baseRefName,
					maxAgeMs: DETAIL_MAX_AGE_MS,
				}))
			)
		);
		return settled.map((s, i) =>
			s.status === 'fulfilled' ? summarize(s.value) : lightSummary(list[i]!, (s.reason as Error).message)
		);
	}

	/** Runs `fetch` on every host; a failed host becomes an error line instead of failing the call. */
	async function collectFrom<T>(fetch: (hostKey: string) => Promise<T[]>): Promise<{ prs: T[]; errors: string[] }> {
		const settled = await Promise.allSettled(prs.hostKeys.map(fetch));
		const out: T[] = [];
		const errors: string[] = [];
		settled.forEach((s, i) => {
			if (s.status === 'fulfilled') out.push(...s.value);
			else errors.push(`${hostname(prs.hostKeys[i]!)}: ${(s.reason as Error).message}`);
		});
		return { prs: out, errors };
	}

	const collect = (reviewers: string[] = []): Promise<{ prs: LightPr[]; errors: string[] }> =>
		collectFrom((h) => prs.listHost(h, reviewers).then((r) => r.prs));

	const followUpItem = (f: FollowUp) => ({
		who: nameOf(f.author),
		where: f.source === 'inline' && f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : f.source,
		text: f.text,
		url: f.url,
		at: f.at,
	});

	const hasFindings = (x: Summary | ReturnType<typeof lightSummary>): boolean =>
		'aiReview' in x && x.aiReview !== null && x.aiReview.unresolved > 0;

	// ---- tools ----

	const hostsWithReviewTeams = Object.values(config.hosts).filter((h) => h.reviewTeams?.length);
	const reviewTeamsByHost = hostsWithReviewTeams.length
		? Object.fromEntries(hostsWithReviewTeams.map((h) => [h.hostname, h.reviewTeams]))
		: null;
	const reviewTeamRequested = (x: Summary | ReturnType<typeof lightSummary>): boolean =>
		'reviewTeamRequested' in x && x.reviewTeamRequested;

	const tools: Tool[] = [
		{
			name: 'team',
			title: 'Team and repos',
			description:
				'List the people on the team (with their login on each GitHub host and their pushPolicy), who "me" is, the repos the dashboard tracks with their push policies, the hosts that find PRs in any repo (anyRepo), what each push policy asks for, and the rule that decides which one applies to a PR. For the policy of one PR, use the pushPolicy on that PR from list_prs, review_queue or get_pr.',
			inputSchema: { type: 'object', properties: {}, additionalProperties: false },
			annotations: { readOnlyHint: true, openWorldHint: false },
			run: async () => ({
				me: me.id,
				team: team.map((m) => ({
					id: m.id,
					name: m.name,
					logins: Object.fromEntries(Object.entries(m.logins).map(([host, login]) => [hostname(host), login])),
					pushPolicy: m.pushPolicy ?? null,
				})),
				repos: config.repos.map((r) => ({
					short: r.short,
					...(r.labels?.length ? { labels: r.labels } : {}),
					repo: `${r.owner}/${r.name}`,
					host: hostname(r.host),
					// The repo's own bot, or its host's: the login whose review threads count as AI review here.
					aiReviewBot: reviewBot(config, r.host, r.owner),
					pushPolicy: r.pushPolicy ?? null,
					...(r.pushPolicyByAuthor ? { pushPolicyByAuthor: r.pushPolicyByAuthor } : {}),
				})),
				pushPolicies: PUSH_POLICIES.map((name) => ({ name, instruction: PUSH_POLICY_INSTRUCTIONS[name] })),
				pushPolicyRule: PUSH_POLICY_RULE,
				aiReview: { label: reviewLabel, bots: Object.fromEntries(Object.values(config.hosts).filter((h) => h.bot).map((h) => [h.hostname, h.bot])) },
				linear: config.linear ? `https://linear.app/${config.linear.workspace}` : null,
				// GitHub teams per host whose review requests put a PR in the team's queue; null when none are set.
				reviewTeams: reviewTeamsByHost,
				// Hosts that find the team's PRs in any repo of some orgs, not only the listed ones: per host key, its hostname and
				// those orgs. null when none.
				anyRepo: anyRepoHosts.length ? Object.fromEntries(anyRepoHosts.map((h) => [h, { hostname: hostname(h), orgs: anyRepoOrgs(config, h) }])) : null,
			}),
		},
		{
			name: 'list_prs',
			title: 'List open team pull requests',
			description:
				`List open pull requests written by the team in ${scopeText}, plus open PRs by any author when the repo includes everyone or the PR matches all the labels set for the repo. Each result says whose review it waits on (and whether one of the configured review teams is requested), who approved, how many AI-review bot threads are unresolved and whether the bot's last review covers the newest commit (aiReview.current: false means a new review may be on its way, null means the bot has not reviewed the PR), who has participated (most recently active first), any Linear tickets, any stacked parent PR, and pushPolicy (follow its instruction before changing the branch). Filter by author, repo, requested reviewer, or review-team request.`,
			inputSchema: {
				type: 'object',
				properties: {
					author: { type: 'string', description: `Only PRs by this person: team id, first name or GitHub login (e.g. "me", "${exampleMember}").` },
					repo: { type: 'string', description: `Only this repo: short name or owner/name (e.g. ${exampleRepos}).` },
					matches_repo_labels: { type: 'boolean', description: 'Only PRs that match all the labels set for their repo (see team), by any author.' },
					waiting_on: { type: 'string', description: "Only PRs that directly request this person's review. Includes PRs by people outside the team." },
					include_drafts: { type: 'boolean', default: true },
					include_dormant: {
						type: 'boolean',
						default: false,
						description: 'Include PRs idle for more than 60 days. PRs that request a review team are always included.',
					},
					has_ai_review_findings: { type: 'boolean', description: `Only PRs with unresolved ${reviewLabel} threads.` },
					review_team_requested: {
						type: 'boolean',
						description:
							"Only open, non-draft PRs that request a review from one of the hosts' reviewTeams (see the team tool), including PRs by people outside the team. Use it to find PRs that are ready for review.",
					},
					limit: { type: 'integer', default: 60, minimum: 1, maximum: 200 },
				},
				additionalProperties: false,
			},
			annotations: { readOnlyHint: true, openWorldHint: true },
			run: async (args) => {
				const authorArg = str(args, 'author');
				const repoArg = str(args, 'repo');
				const waitingArg = str(args, 'waiting_on');
				const author = authorArg ? requireMember(authorArg) : null;
				const repo = repoArg ? findRepo(repoArg) : null;
				const reviewer = waitingArg ? requireMember(waitingArg) : null;
				const includeDrafts = bool(args, 'include_drafts') ?? true;
				const includeDormant = bool(args, 'include_dormant') ?? false;
				const onlyFindings = bool(args, 'has_ai_review_findings') ?? false;
				const onlyTeam = bool(args, 'review_team_requested') ?? false;
				const onlyLabels = bool(args, 'matches_repo_labels') ?? false;
				const limit = Math.min(int(args, 'limit') ?? 60, 200);
				if (onlyTeam && !reviewTeamsByHost) {
					throw new Error('No host lists reviewTeams in config.json, so no PR can request one.');
				}

				const { prs: all, errors } = await collect(reviewer ? [reviewer.id] : []);
				let picked = all.filter((p) => {
					if (reviewer && !p.requestedFor.includes(reviewer.id)) return false;
					// The review-team search also finds PRs by people outside the team; keep those for this filter.
					if (onlyTeam && !p.teamRequested) return false;
					if (onlyLabels && !p.matchesRepoLabels) return false;
					if (!reviewer && !p.authoredByTeam && !p.inAllAuthorsRepo && !p.matchesRepoLabels && !onlyTeam) return false;
					if (author && author.logins[p.host] !== p.author.login) return false;
					if (repo && !inRepo(p, repo)) return false;
					if (!includeDrafts && p.isDraft) return false;
					// A PR that requests a review team waits on the team, so it stays even when idle, like a direct request.
					const dormant = Date.now() - new Date(p.updatedAt).getTime() > DORMANT_MS;
					if (!includeDormant && dormant && !reviewer && !p.teamRequested) return false;
					return true;
				});
				picked.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
				const matchedBeforeDetails = picked.length;
				// These filters need details (the team request may have been cleared since the search), so apply the limit only after them.
				const needsDetails = onlyFindings || onlyTeam;
				if (!needsDetails) picked = picked.slice(0, limit);
				let items = await details(picked);
				if (needsDetails) {
					// A PR whose details failed can't be checked against these filters; report it instead of dropping it silently.
					for (const x of items) if ('error' in x) errors.push(`${x.url}: ${x.error}`);
					items = items.filter((x) => !('error' in x));
				}
				if (onlyFindings) items = items.filter(hasFindings);
				if (onlyTeam) items = items.filter(reviewTeamRequested);
				const matched = needsDetails ? items.length : matchedBeforeDetails;
				items = items.slice(0, limit);
				return { count: items.length, matchedBeforeLimit: matched, errors, pullRequests: items };
			},
		},
		{
			name: 'review_queue',
			title: 'Review queue for a person',
			description:
				`Open PRs in ${scopeText} that are waiting on one person (default: "me", the dashboard owner), with the reason for each: "requested" (their review is directly requested), "team" (a review team they belong to is requested; never on their own PRs, drafts or PRs they approved, nor while they posted after the author's last activity), "turn" (someone else had the last word on a PR they wrote; taking part in someone else's PR does not count), "author" (they wrote it, changes were requested, and nothing was pushed since), or "reply" (they are assigned to someone else's PR, as an assignee or as a reviewer asked directly who has since reviewed, and the author commented, reviewed or pushed after their last post; not once they approved or the request was removed). Use it to answer "what is waiting on me?" or "on ${exampleMember}?". Set reasons to keep only PRs with at least one of those reasons, for example ["requested", "team"] for the reviews asked of them; each PR still lists all of its reasons. PRs idle for more than 60 days are left out unless their review, or a review team's, is requested.`,
			inputSchema: {
				type: 'object',
				properties: {
					person: { type: 'string', default: 'me', description: 'Team id, first name or GitHub login.' },
					reasons: {
						type: 'array',
						items: { type: 'string', enum: WAIT_REASONS },
						description: 'Only PRs with at least one of these reasons. Default: every reason.',
					},
				},
				additionalProperties: false,
			},
			annotations: { readOnlyHint: true, openWorldHint: true },
			run: async (args) => {
				const person = requireMember(str(args, 'person') ?? 'me');
				const only = reasons(args, 'reasons') ?? WAIT_REASONS;
				const { prs: all, errors } = await collect([person.id]);
				// "turn", "author" and "reply" depend on activity, not just requests, so they need the details of every
				// non-dormant PR. "requested" and "team" need a review request, which the list already shows.
				const byActivity = only.includes('turn') || only.includes('author') || only.includes('reply');
				const candidates = all.filter(
					(p) =>
						p.requestedFor.includes(person.id) || p.teamRequested || (byActivity && Date.now() - new Date(p.updatedAt).getTime() <= DORMANT_MS)
				);
				const settled = await Promise.allSettled(
					prs.getDetails(
						candidates.map((p) => ({ host: p.host, owner: p.owner, repo: p.repo, number: p.number, head: p.headRefName, base: p.baseRefName, maxAgeMs: DETAIL_MAX_AGE_MS }))
					)
				);
				const waiting: (Summary & { waitingBecause: WaitReason[] })[] = [];
				settled.forEach((s, i) => {
					if (s.status === 'rejected') {
						errors.push(`${candidates[i]!.url}: ${(s.reason as Error).message}`);
						return;
					}
					const why = waitReasons(s.value, person);
					if (why.some((r) => only.includes(r))) waiting.push({ ...summarize(s.value), waitingBecause: why });
				});
				waiting.sort((a, b) => b.updated.localeCompare(a.updated));
				return { person: person.name, count: waiting.length, errors, pullRequests: waiting };
			},
		},
		{
			name: 'merged_prs',
			title: 'Merged team pull requests',
			description:
				`Pull requests written by the team in ${scopeText} that merged in a range: ` +
				'"this-week" (since Monday 00:00), "last-week" (the Monday-to-Sunday before) or "last-30-days". Times are in the server\'s local time zone. Returns a count per person and the PRs, newest first. Each PR says who merged it (`mergedBy`) and whether a person other than the author approved it (`approvedByHuman`; an approval from a bot does not count). Each PR has `followUps`: how many non-blocking asks people left on it (items under headings like "Optional:" or "Does not block:", and lines that ask for a follow-up, a separate PR or a TODO); null when they could not be fetched. Asks written before the last commit, or in a resolved or outdated thread, may be done already and are not counted or listed. Set include_follow_ups to list them, or call get_pr for one PR. Filter by author or repo.',
			inputSchema: {
				type: 'object',
				properties: {
					range: { type: 'string', enum: [...MERGED_RANGES], default: 'this-week' },
					author: { type: 'string', description: `Only PRs by this person: team id, first name or GitHub login (e.g. "me", "${exampleMember}").` },
					repo: { type: 'string', description: `Only this repo: short name or owner/name (e.g. ${exampleRepos}).` },
					include_follow_ups: { type: 'boolean', default: false, description: "List each PR's follow-ups (who, where, the line, a link), not only the count." },
				},
				additionalProperties: false,
			},
			annotations: { readOnlyHint: true, openWorldHint: true },
			run: async (args) => {
				const withItems = bool(args, 'include_follow_ups') ?? false;
				const range = str(args, 'range') ?? 'this-week';
				if (!isMergedRange(range)) throw new Error(`\`range\` must be one of: ${MERGED_RANGES.join(', ')}`);
				const authorArg = str(args, 'author');
				const repoArg = str(args, 'repo');
				const author = authorArg ? requireMember(authorArg) : null;
				const repo = repoArg ? findRepo(repoArg) : null;

				const cut: string[] = [];
				const { prs: all, errors } = await collectFrom<MergedPr>(async (h) => {
					const { prs: list, total } = await prs.listMerged(h);
					if (total > list.length) cut.push(`${hostname(h)}: showing the newest ${list.length} of ${total} merged PRs`);
					return list;
				});
				errors.push(...cut);
				const now = new Date();
				const picked = mergedInRange(all, team.flatMap((m) => Object.values(m.logins)), range, now).filter(
					(p) =>
						(!repo || inRepo(p, repo)) &&
						(!author || author.logins[p.host]?.toLowerCase() === p.author.toLowerCase())
				);
				const { start, end } = rangeBounds(range, now);
				// Cached per PR; uncached ones cost one query per 10 PRs of a repo.
				const fu = await prs.getFollowUps(picked);
				for (const p of picked) if (fu.errors[p.key]) errors.push(`follow-ups for ${p.url}: ${fu.errors[p.key]}`);
				// One entry per person, even with a different login on each host.
				const byPerson = Object.fromEntries(countByAuthor(picked, (login) => team.find((t) => Object.values(t.logins).some((x) => x.toLowerCase() === login.toLowerCase()))?.name ?? login));
				return {
					range,
					from: start.toISOString(),
					to: (end ?? now).toISOString(),
					count: picked.length,
					byPerson,
					errors,
					pullRequests: picked.map((p) => ({
						ref: `${repoShort(p.host, p.owner, p.repo)}#${p.number}`,
						url: p.url,
						title: p.title,
						author: nameOf(p.author),
						merged: p.mergedAt,
						mergedBy: p.mergedBy ? nameOf(p.mergedBy) : null,
						approvedByHuman: p.approvedByHuman,
						followUps: fu.followUps[p.key] ? liveFollowUps(fu.followUps[p.key]).length : null,
						...(withItems && liveFollowUps(fu.followUps[p.key]).length ? { followUpItems: liveFollowUps(fu.followUps[p.key]).map(followUpItem) } : {}),
					})),
				};
			},
		},
		{
			name: 'get_pr',
			title: 'Pull request details',
			description:
				'Full status of one pull request: reviewers waiting, approvals, every unresolved AI-review bot finding (severity, file, link), participants and when each was last active (who to ping), the most recent activity (who acted last, and whether it was the author or "me"), checks, conflicts, how old the base is (baseAgeHours, and baseTooOld when the repo sets maxBaseAgeHours), Linear tickets, stacked PRs, follow-ups (non-blocking asks left in the description, reviews and comments, with who wrote each and a link; `followUpsMaybeDone` counts the asks written before the last commit, which are left out), any local herdr terminal panes working on it, and pushPolicy: how changes to the branch should arrive (review-only, stacked-pr or push), where that came from, and an instruction to follow before committing to the branch. Give a PR URL, or a repo plus number.',
			inputSchema: {
				type: 'object',
				properties: {
					url: { type: 'string', description: `PR URL on a configured host (${Object.values(config.hosts).map((h) => h.hostname).join(', ')}).` },
					repo: { type: 'string', description: 'Short name or owner/name, used with number.' },
					number: { type: 'integer' },
				},
				additionalProperties: false,
			},
			annotations: { readOnlyHint: true, openWorldHint: true },
			run: async (args) => {
				const url = str(args, 'url');
				let target = url ? parsePrUrl(url) : null;
				if (url && !target) throw new Error(`Not a pull request URL on a configured host: ${url}`);
				if (!target) {
					const repoArg = str(args, 'repo');
					const number = int(args, 'number');
					if (!repoArg || !number) throw new Error('Give a url, or both repo and number.');
					const r = findRepo(repoArg);
					if (r.host === null) throw new Error(`${r.owner}/${r.name} is in scope on more than one host; give the PR URL instead.`);
					target = { host: r.host, owner: r.owner, repo: r.name, number };
				}
				const [d, fu] = await Promise.all([prs.getDetail({ ...target, maxAgeMs: DETAIL_MAX_AGE_MS }), prs.getFollowUps([target])]);
				const found = Object.values(fu.followUps)[0];
				const followUps = found ? liveFollowUps(found).map(followUpItem) : { unavailable: Object.values(fu.errors)[0] ?? 'unknown error' };
				const maybeDone = found ? found.length - liveFollowUps(found).length : 0;
				// Panes in the local herdr session working on this PR (only when herdr is installed and running).
				// Match against every tracked PR, as the dashboard does, so a session that surveys many PRs
				// isn't mistaken for one working on this PR.
				const { prs: tracked } = await collect([]);
				const matchList = tracked
					.filter((p) => p.key !== d.key)
					.map((p) => ({ key: p.key, host: p.host, owner: p.owner, repo: p.repo, number: p.number, url: p.url, headRefName: p.headRefName }));
				matchList.push({ key: d.key, host: d.host, owner: d.owner, repo: d.repo, number: d.number, url: d.url, headRefName: d.headRefName });
				const h = await herdr.links(matchList);
				const herdrPanes = h.available
					? (h.links[d.key] ?? []).map((p) => ({
							paneId: p.paneId,
							where: [p.workspaceLabel, p.tabLabel].filter(Boolean).join(' / ') || p.workspaceId,
							title: p.title,
							agent: p.agent,
							agentStatus: p.agentStatus,
							linkedBy: p.signals,
							git: p.git,
						}))
					: { unavailable: h.reason };
				return { ...summarize(d, { findings: true }), followUps, ...(maybeDone ? { followUpsMaybeDone: maybeDone } : {}), herdrPanes };
			},
		},
	];
	const toolByName = new Map(tools.map((t) => [t.name, t]));

	// ---- JSON-RPC dispatch ----

	async function dispatch(msg: unknown): Promise<JsonRpcResponse | null> {
		if (!isRequest(msg)) {
			const id = typeof msg === 'object' && msg !== null ? ((msg as { id?: JsonRpcId }).id ?? null) : null;
			return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid request' } };
		}
		const { id, method, params = {} } = msg;
		const isNotification = id === undefined || id === null;
		const ok = (result: unknown): JsonRpcResponse | null => (isNotification ? null : { jsonrpc: '2.0', id, result });
		const fail = (code: number, message: string): JsonRpcResponse | null =>
			isNotification ? null : { jsonrpc: '2.0', id, error: { code, message } };

		switch (method) {
			case 'initialize': {
				const requested = params.protocolVersion;
				const version = PROTOCOL_VERSIONS.find((v) => v === requested) ?? PROTOCOL_VERSIONS[0];
				return ok({
					protocolVersion: version,
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: 'shepherd', title: 'Shepherd PR dashboard', version: '0.3.0' },
					instructions:
						"Read-only view of the team's pull requests. Use review_queue for what waits on someone's review, list_prs for the team's open PRs, merged_prs for what the team merged this week, last week or in the last 30 days, get_pr for one PR's AI-review findings and who to ping, team for the roster. Every PR carries a pushPolicy: follow its instruction before pushing to the PR's branch or opening a PR against it. Your own PRs always allow pushes.",
				});
			}
			case 'ping':
				return ok({});
			case 'tools/list':
				return ok({
					tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })),
				});
			case 'tools/call': {
				const tool = typeof params.name === 'string' ? toolByName.get(params.name) : undefined;
				if (!tool) return fail(-32602, `Unknown tool: ${String(params.name)}`);
				const args = typeof params.arguments === 'object' && params.arguments !== null ? (params.arguments as Args) : {};
				try {
					const result = await tool.run(args);
					return ok({ content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] });
				} catch (e) {
					return ok({ content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true });
				}
			}
			case 'resources/list':
				return ok({ resources: [] });
			case 'prompts/list':
				return ok({ prompts: [] });
			default:
				if (method.startsWith('notifications/')) return null;
				return fail(-32601, `Method not found: ${method}`);
		}
	}

	const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
		Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });

	return async function handleMcp(req: Request): Promise<Response> {
		// Guard against DNS rebinding: only local pages (or non-browser clients) may call.
		const origin = req.headers.get('origin');
		if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)) {
			return json(403, { error: 'forbidden origin' });
		}
		if (req.method !== 'POST') return json(405, { error: 'This MCP server is stateless; use POST.' }, { allow: 'POST' });

		const raw = await req.text();
		if (raw.length > MAX_BODY_BYTES) return new Response(null, { status: 413 });
		let body: unknown;
		try {
			body = JSON.parse(raw);
		} catch {
			return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
		}
		const batch = Array.isArray(body);
		const replies = (await Promise.all((batch ? (body as unknown[]) : [body]).map(dispatch))).filter(
			(r): r is JsonRpcResponse => r !== null
		);
		if (!replies.length) return new Response(null, { status: 202 });
		return json(200, batch ? replies : replies[0]);
	};
}
