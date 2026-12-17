import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configFile, problems, warnings } from './config.ts';
import { ghEnv } from './gh.ts';
import { isProxyUrl, proxyUrl } from './proxy.ts';
import { settingsFromConfig } from './settings.ts';
import type { Config } from './types.ts';

const config = (): Config => ({
	me: 'alice',
	team: [{ id: 'alice', name: 'Alice', short: 'Alice', logins: { github: 'alice-gh', ghe: 'alice-ghe' } }],
	hosts: {
		github: { hostname: 'github.com', label: 'GitHub', bot: null },
		ghe: { hostname: 'github.example.com', label: 'GHE', bot: null, proxy: 'socks5://user:secret@127.0.0.1:8080' },
	},
	repos: [{ host: 'github', owner: 'example-org', name: 'app', short: 'app' }],
});

describe('a proxy URL', () => {
	test('has a scheme that gh can use, and a host', () => {
		for (const url of ['socks5://127.0.0.1:8080', 'socks5h://proxy.example.com:1080', 'http://localhost:3128', 'https://proxy.example.com']) {
			expect([url, isProxyUrl(url)]).toEqual([url, true]);
		}
		for (const value of ['127.0.0.1:8080', '~/.proxychains.conf', 'ftp://proxy.example.com', 'socks5://', '', 8080, null]) {
			expect([value, isProxyUrl(value)]).toEqual([value, false]);
		}
	});

	test('keeps its host without a loopback name', () => {
		expect(proxyUrl('socks5://127.0.0.1:8080')).toBe('socks5://127.0.0.1:8080');
		expect(proxyUrl('socks5://127.0.0.1:8080', '')).toBe('socks5://127.0.0.1:8080');
	});

	test('with a loopback name, a loopback host becomes that name', () => {
		const name = 'host.docker.internal';
		expect(proxyUrl('socks5://127.0.0.1:8080', name)).toBe('socks5://host.docker.internal:8080');
		expect(proxyUrl('socks5h://localhost:8080', name)).toBe('socks5h://host.docker.internal:8080');
		expect(proxyUrl('socks5://[::1]:8080', name)).toBe('socks5://host.docker.internal:8080');
		expect(proxyUrl('socks5://user:secret@127.0.0.1:8080', name)).toBe('socks5://user:secret@host.docker.internal:8080');
		expect(new URL(proxyUrl('http://LOCALHOST:3128', name)).host).toBe('host.docker.internal:3128');
	});

	test('with a loopback name, any other host stays', () => {
		expect(proxyUrl('socks5://proxy.example.com:8080', 'host.docker.internal')).toBe('socks5://proxy.example.com:8080');
		expect(proxyUrl('socks5://127.0.0.2:8080', 'host.docker.internal')).toBe('socks5://127.0.0.2:8080');
	});
});

describe("a host's proxy goes only to the gh calls for that host", () => {
	const base = { HTTPS_PROXY: 'http://inherited:1', https_proxy: 'http://inherited:2', NO_PROXY: 'github.example.com', no_proxy: 'github.example.com', PATH: '/bin' };

	test('a host without a proxy keeps the proxy settings that the server inherited', () => {
		expect(ghEnv('github.com', base)).toMatchObject(base);
	});

	test('a host with a proxy uses it, whatever the server inherited', () => {
		const env = ghEnv('github.example.com', base, 'socks5://127.0.0.1:8080');
		expect([env.HTTPS_PROXY, env.https_proxy, env.NO_PROXY, env.no_proxy, env.PATH]).toEqual(['socks5://127.0.0.1:8080', undefined, undefined, undefined, '/bin']);
	});

	test('in the Docker image, a loopback proxy is on the computer that runs Docker', () => {
		const env = ghEnv('github.example.com', { ...base, SHEPHERD_PROXY_LOOPBACK: 'host.docker.internal' }, 'socks5://127.0.0.1:8080');
		expect(env.HTTPS_PROXY).toBe('socks5://host.docker.internal:8080');
	});
});

describe('proxy in config.json', () => {
	test('a proxy URL is not a problem', () => {
		expect(problems(config())).toEqual([]);
	});

	test('a value that is not a proxy URL is a problem', () => {
		for (const value of ['~/.proxychains.conf', '127.0.0.1:8080', 8080, null]) {
			const c = config();
			(c.hosts.ghe as unknown as Record<string, unknown>).proxy = value;
			expect(problems(c)).toEqual(['hosts.ghe.proxy must be a proxy URL that starts with http://, https://, socks5:// or socks5h://, such as socks5://127.0.0.1:8080, or no such field']);
		}
	});

	test('a host with proxy and proxychains gets a warning', () => {
		expect(warnings(config())).toEqual([]);
		const c = config();
		c.hosts.ghe!.proxychains = '~/.proxychains.conf';
		expect(warnings(c)).toEqual(['hosts.ghe has proxy and proxychains; gh uses proxy, and proxychains is not used']);
	});

	test('the settings say that the host goes through a proxy, never the URL', () => {
		const s = settingsFromConfig(config());
		expect(s.deployment.hosts.ghe!.proxied).toBe(true);
		expect(s.deployment.hosts.github!.proxied).toBeUndefined();
		expect(JSON.stringify(s)).not.toContain('secret');
		expect(JSON.stringify(s)).not.toContain('8080');
	});
});

describe('the path of the config file', () => {
	const inFolder = async (files: string[], run: (root: string) => Promise<void>) => {
		// macOS reaches its temp folder through a link; the real path is the one to compare.
		const root = await realpath(await mkdtemp(join(tmpdir(), 'shepherd-config-')));
		try {
			await mkdir(join(root, 'config'));
			for (const file of files) await writeFile(join(root, file), '{}');
			await run(root);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	};

	test('config/config.json is the file, also before it exists', () =>
		inFolder([], async (root) => {
			expect(await configFile(root, undefined)).toEqual({ file: join(root, 'config', 'config.json') });
		}));

	test('a config.json in the project folder is read when config/config.json does not exist', () =>
		inFolder(['config.json'], async (root) => {
			expect(await configFile(root, undefined)).toEqual({ file: join(root, 'config.json') });
		}));

	test('with both files, config/config.json is read and the other one is named', () =>
		inFolder(['config.json', 'config/config.json'], async (root) => {
			expect(await configFile(root, undefined)).toEqual({ file: join(root, 'config', 'config.json'), unused: join(root, 'config.json') });
		}));

	test('a config.json that links to config/config.json is the same file', () =>
		inFolder(['config/config.json'], async (root) => {
			await symlink(join('config', 'config.json'), join(root, 'config.json'));
			expect(await configFile(root, undefined)).toEqual({ file: join(root, 'config', 'config.json') });
		}));

	test('SHEPHERD_CONFIG names another file, by a path from the project folder or a full path', () =>
		inFolder(['config.json', 'config/config.json'], async (root) => {
			expect(await configFile(root, 'other/team.json')).toEqual({ file: join(root, 'other', 'team.json') });
			expect(await configFile(root, '/etc/shepherd/config.json')).toEqual({ file: '/etc/shepherd/config.json' });
		}));
});
