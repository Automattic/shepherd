// Loads and checks config/config.json (or the file named by SHEPHERD_CONFIG).

import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveFeatures, type Features } from './features.ts';
import { isProxyUrl } from './proxy.ts';
import { fromPointer, validate } from './schema.ts';
import { documentFromConfig } from './settings.ts';
import { SETTINGS_SCHEMA } from './settings-schema.ts';
import { anyRepoOrgs } from './repo-scope.ts';
import { API_VERSION, type AnyRepoScope, type Config, type PublicConfig } from './types.ts';

/** The project root (one level above src/). */
export const ROOT = join(import.meta.dir, '..');

export const DEFAULT_PORT = 5050;

export function expandHome(p: string): string {
	return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

/** config.json keeps review teams and any-repo scopes under `hosts.<key>`, so messages name them there. */
function configPath(segments: string[]): string[] {
	const [key, host, ...rest] = segments;
	return (key === 'reviewTeams' || key === 'anyRepo') && host !== undefined ? ['hosts', host, key, ...rest] : segments;
}

/** The settings document has no `proxy` (the API never sends the URL), so the schema cannot check it. */
function proxyProblems(c: Partial<Config>): string[] {
	const hosts: unknown = c.hosts;
	if (typeof hosts !== 'object' || hosts === null) return [];
	return Object.entries(hosts as Record<string, unknown>).flatMap(([key, h]) => {
		const proxy = typeof h === 'object' && h !== null ? (h as { proxy?: unknown }).proxy : undefined;
		if (proxy === undefined || isProxyUrl(proxy)) return [];
		return [`hosts.${key}.proxy must be a proxy URL that starts with http://, https://, socks5:// or socks5h://, such as socks5://127.0.0.1:8080, or no such field`];
	});
}

/**
 * Checks a parsed config and returns a list of problems. The rules are the settings schema
 * (src/settings-schema.ts), plus the check of each host's `proxy`.
 */
export function problems(c: Partial<Config>): string[] {
	const doc = documentFromConfig(c);
	const out = validate(SETTINGS_SCHEMA, doc, { rewritePath: configPath }).map((e) => {
		// A config from before `logins` gets a hint on how to move it.
		const [, area, list, index, field] = fromPointer(e.pointer);
		const legacy = area === 'personal' && list === 'team' && field === 'logins' && e.keyword === 'required' ? (c.team?.[Number(index)] as unknown as Record<string, unknown>) : undefined;
		if (legacy && (legacy.ghe || legacy.github)) {
			return `team[${index}] (${String(legacy.id)}) uses the old "ghe"/"github" fields; move them into "logins": { "<host key>": "<login>" }`;
		}
		return e.message;
	});
	// A message can come from more than one check (an item with neither id nor name, for example).
	return [...new Set([...out, ...proxyProblems(c)])];
}

/** Valid but likely unintended settings. They are printed at startup and don't stop the server. */
export function warnings(c: Config): string[] {
	const out: string[] = [];
	for (const [key, h] of Object.entries(c.hosts)) {
		// problems() already checked that each value is a number of MIN_ROW_REFRESH_MS or more.
		const { rowRefreshFloorMs: floor, rowRefreshLowBudgetMs: low } = h;
		if (h.proxy && h.proxychains) out.push(`hosts.${key} has proxy and proxychains; gh uses proxy, and proxychains is not used`);
		if (floor !== undefined && low !== undefined && low < floor) {
			out.push(`hosts.${key}.rowRefreshLowBudgetMs (${low}) is less than rowRefreshFloorMs (${floor}); when the budget is low, the page uses the floor`);
		}
		// "Add more repos" turns a host's default orgs into its own orgs, which count toward limits.maxOrgs.
		const maxOrgs = c.limits?.maxOrgs;
		if (maxOrgs !== undefined && (h.defaultOrgs?.length ?? 0) > maxOrgs) {
			out.push(`hosts.${key}.defaultOrgs has ${h.defaultOrgs!.length} orgs, more than limits.maxOrgs (${maxOrgs}); a save that keeps them as the host's own orgs is refused`);
		}
	}
	c.repos.forEach((r, i) => {
		if (!r.pushPolicyByAuthor) return;
		const where = `repos[${i}] (${r.owner}/${r.name}) pushPolicyByAuthor`;
		const host = c.hosts[r.host]?.hostname ?? r.host;
		// Which team member or outside login each key names, matched the way resolvePushPolicy matches it.
		const seen = new Map<string, string>();
		for (const key of Object.keys(r.pushPolicyByAuthor)) {
			const k = key.toLowerCase();
			const byId = c.team.find((m) => m.id.toLowerCase() === k);
			const byLogin = c.team.find((m) => m.logins[r.host]?.toLowerCase() === k);
			if (byId && byLogin && byId !== byLogin) {
				out.push(`${where}."${key}" is the team id of ${byId.id} and the ${host} login of ${byLogin.id}; it applies only to ${byId.id}`);
			}
			const who = byId ? `team member ${byId.id}` : byLogin ? `team member ${byLogin.id}` : `the ${host} login "${k}"`;
			if (!byId && !byLogin) {
				out.push(`${where}."${key}" matches no team id or ${host} login on the team, so it applies only to an outside author with that login`);
			}
			const prev = seen.get(who);
			if (prev !== undefined) out.push(`${where}."${key}" and "${prev}" both name ${who}; keep one`);
			else seen.set(who, key);
		}
	});
	return out;
}

/**
 * The path of the config file: the file that SHEPHERD_CONFIG names, or else config/config.json. The file is in a folder
 * of its own so that a container can mount the folder, and the server on this computer and the container use one file.
 * A config.json in the project folder, from before that folder, is read only when config/config.json does not exist;
 * `unused` is that file when both exist and it is not a link to the same file.
 */
export async function configFile(root: string = ROOT, named: string | undefined = process.env.SHEPHERD_CONFIG): Promise<{ file: string; unused?: string }> {
	if (named) return { file: resolve(root, named) };
	const file = join(root, 'config', 'config.json');
	const old = join(root, 'config.json');
	const [real, realOld] = await Promise.all([realpath(file).catch(() => null), realpath(old).catch(() => null)]);
	if (real === null) return { file: realOld === null ? file : old };
	return realOld === null || realOld === real ? { file } : { file, unused: old };
}

/** The config file, its text and its config. A broken file stops the process: startup is the only place that exits. */
export async function loadConfig(): Promise<{ file: string; text: string; config: Config }> {
	const { file, unused } = await configFile();
	const f = Bun.file(file);
	if (!(await f.exists())) {
		fail(`No config found at ${file}.\nCopy the example and fill in your team:\n\n  mkdir -p config && cp config.example.json config/config.json\n`);
	}
	if (unused) console.warn(`The server reads ${file}. It does not read ${unused}; move its settings, then delete it.`);
	const text = await f.text();
	let parsed: Partial<Config>;
	try {
		parsed = JSON.parse(text) as Partial<Config>;
	} catch (e) {
		fail(`${file} is not valid JSON: ${(e as Error).message}`);
	}
	const issues = problems(parsed);
	if (issues.length) fail(`${file} has problems:\n${issues.map((p) => `  - ${p}`).join('\n')}`);
	const notes = warnings(parsed as Config);
	if (notes.length) console.warn(`${file} has settings to check:\n${notes.map((p) => `  - ${p}`).join('\n')}`);
	return { file, text, config: parsed as Config };
}

/**
 * The features that this server has. herdr.enabled: false turns the herdr chips off too, so the page does not ask for them.
 * The local server always has the settings API.
 */
export function configFeatures(config: Config): Features {
	return resolveFeatures({ ...config.features, ...(config.herdr?.enabled === false ? { herdr: false } : {}), settings: true });
}

/** The host's effective any-repo scope for the page, also for a host with no listed repos that searches its `defaultOrgs`. */
function anyRepoOf(config: Config, hostKey: string): { anyRepo?: AnyRepoScope } {
	const orgs = anyRepoOrgs(config, hostKey);
	return orgs === null ? {} : { anyRepo: { orgs } };
}

export function publicConfig(config: Config): PublicConfig {
	return {
		apiVersion: API_VERSION,
		me: config.me,
		team: config.team,
		repos: config.repos,
		hosts: Object.fromEntries(
			Object.entries(config.hosts).map(([k, h]) => [
				k,
				{ hostname: h.hostname, label: h.label, bot: h.bot, ...(h.botsByOwner ? { botsByOwner: h.botsByOwner } : {}), ...anyRepoOf(config, k), rowRefreshFloorMs: h.rowRefreshFloorMs, rowRefreshLowBudgetMs: h.rowRefreshLowBudgetMs },
			])
		),
		linear: config.linear ?? null,
		aiReviewLabel: config.aiReviewLabel || 'AI review',
		features: configFeatures(config),
		refresh: config.refresh ?? 'rows',
		// The local server has no team or member views.
		mode: 'personal',
	};
}
