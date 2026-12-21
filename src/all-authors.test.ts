// Open PRs by anyone in a repo, with or without a label search. Run with `bun test`.

import { describe, expect, test } from 'bun:test';
import type { GhRunner } from './gh.ts';
import { createPrService } from './prs.ts';
import type { Config, RepoConfig, TeamMember } from './types.ts';

const alice: TeamMember = { id: 'alice', name: 'Alice', short: 'Alice', logins: { github: 'alice' } };

const node = (repo: string, number: number, author: string) => ({
	number,
	title: `PR ${number}`,
	url: `https://github.com/example-org/${repo}/pull/${number}`,
	isDraft: false,
	updatedAt: '2026-01-02T00:00:00Z',
	createdAt: '2026-01-01T00:00:00Z',
	headRefName: `b${number}`,
	baseRefName: 'main',
	author: { login: author },
	repository: { name: repo, owner: { login: 'example-org' } },
});

function service(repos: RepoConfig[], page?: (q: string, after: unknown) => unknown) {
	const queries: string[] = [];
	const gh: GhRunner = {
		rate: {},
		get: () => Promise.reject(new Error('not used')),
		query: async <T>(_host: string, _q: string, vars?: Record<string, unknown>) => {
			const q = String(vars?.q);
			queries.push(q);
			if (page) return { search: page(q, vars?.after) } as T;
			// The open repo has a PR by the team and one by an outsider; the team-only repo has one by the team.
			const nodes = q.includes('author:')
				? [node('app', 1, 'alice')]
				: q.includes('repo:example-org/open')
					? [node('open', 2, 'alice'), node('open', 3, 'outsider')]
					: [];
			return { search: { issueCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } as T;
		},
	};
	const config: Config = {
		me: 'alice',
		team: [alice],
		hosts: { github: { hostname: 'github.com', label: 'GitHub', bot: null } },
		repos,
	};
	return { prs: createPrService(config, gh), queries };
}

describe('listHost with allAuthors repos', () => {
	const app: RepoConfig = { host: 'github', owner: 'example-org', name: 'app', short: 'app' };
	const open: RepoConfig = { host: 'github', owner: 'example-org', name: 'open', short: 'open', allAuthors: true };

	test('without allAuthors, only the team search runs', async () => {
		const { prs, queries } = service([app]);
		const { prs: list } = await prs.listHost('github', []);
		expect(queries).toEqual(['is:pr is:open repo:example-org/app author:alice']);
		expect(list.every((p) => !p.inAllAuthorsRepo)).toBe(true);
	});

	test('an allAuthors repo is searched without the author filter, and kept out of the team search', async () => {
		const { prs, queries } = service([app, open]);
		const { prs: list } = await prs.listHost('github', []);
		expect(queries.sort()).toEqual(['is:pr is:open repo:example-org/app author:alice', 'is:pr is:open repo:example-org/open']);
		const byNumber = new Map(list.map((p) => [p.number, p]));
		expect([...byNumber.keys()].sort()).toEqual([1, 2, 3]);
		expect(byNumber.get(1)).toMatchObject({ authoredByTeam: true, inAllAuthorsRepo: false });
		expect(byNumber.get(2)).toMatchObject({ authoredByTeam: true, inAllAuthorsRepo: true });
		expect(byNumber.get(3)).toMatchObject({ authoredByTeam: false, inAllAuthorsRepo: true });
	});

	test('when every repo on the host is allAuthors, no team search runs', async () => {
		const { prs, queries } = service([open]);
		await prs.listHost('github', []);
		expect(queries).toEqual(['is:pr is:open repo:example-org/open']);
	});
});

describe('repo labels', () => {
	const feature = '[Feature] Real-time Collaboration';
	const bug = '[Type] Bug';
	const app: RepoConfig = { host: 'github', owner: 'example-org', name: 'app', short: 'app', labels: [feature, bug] };
	const page = (nodes: ReturnType<typeof node>[], total = nodes.length, cursor: string | null = null) => ({
		nodes, issueCount: total, pageInfo: { hasNextPage: !!cursor, endCursor: cursor },
	});

	test('one search per repo requires every label, includes outside authors, and merges other matches', async () => {
		const lib = { ...app, name: 'lib', short: 'lib', labels: [bug] };
		const { prs, queries } = service([app, lib, { ...app, name: 'other', short: 'other', labels: [] }], (q) => {
			if (q.includes('author:')) return page([node('app', 1, 'alice'), node('app', 2, 'alice')]);
			if (q.includes('user-review-requested:')) return page([node('app', 3, 'sam')]);
			if (q.includes('label:') && q.includes('repo:example-org/app')) return page([node('app', 2, 'alice'), node('app', 3, 'sam'), node('app', 4, 'lee')]);
			if (q.includes('label:')) return page([node('lib', 1, 'lee')]);
			return page([]);
		});
		const { prs: list } = await prs.listHost('github', ['alice']);
		expect(queries.filter((q) => q.includes('label:'))).toEqual([
			`is:pr is:open repo:example-org/app label:"${feature}" label:"${bug}" sort:created-asc`,
			`is:pr is:open repo:example-org/lib label:"${bug}" sort:created-asc`,
		]);
		expect(list).toHaveLength(5);
		const byKey = new Map(list.map((pr) => [`${pr.repo}#${pr.number}`, pr]));
		expect(byKey.get('app#1')).toMatchObject({ authoredByTeam: true, matchesRepoLabels: false });
		expect(byKey.get('app#2')).toMatchObject({ authoredByTeam: true, matchesRepoLabels: true });
		expect(byKey.get('app#3')).toMatchObject({ requestedFor: ['alice'], matchesRepoLabels: true });
		expect(byKey.get('app#4')).toMatchObject({ authoredByTeam: false, inAllAuthorsRepo: false, matchesRepoLabels: true });
		expect(byKey.get('lib#1')).toMatchObject({ matchesRepoLabels: true });
	});

	test('allAuthors still lists nonmatches and labels identify the matching subset', async () => {
		const { prs } = service([{ ...app, allAuthors: true }], (q) =>
			page(q.includes('label:') ? [node('app', 2, 'sam')] : [node('app', 1, 'sam'), node('app', 2, 'sam')])
		);
		const { prs: list } = await prs.listHost('github', []);
		expect(list.map((p) => [p.number, p.inAllAuthorsRepo, p.matchesRepoLabels])).toEqual([[1, true, false], [2, true, true]]);
	});

	test('the label search continues beyond five pages without losing PRs created in the same second', async () => {
		const nodes = Array.from({ length: 502 }, (_, i) => ({
			...node('app', i + 1, 'sam'), createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor((i + 1) / 2))).toISOString(),
		}));
		const { prs } = service([app], (q, after) => {
			if (!q.includes('label:')) return page([]);
			if (q.includes(`created:>=${nodes[499]!.createdAt}`)) return page(nodes.slice(499));
			const start = Number(after);
			return page(nodes.slice(start, start + 100), nodes.length, String(start + 100));
		});
		const { prs: list } = await prs.listHost('github', []);
		expect(list.map((p) => p.number)).toEqual(nodes.map((n) => n.number));
	});
});
