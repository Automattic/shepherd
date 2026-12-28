import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Keep the documented host-facing CSS API unchanged; every internal class
// uses a unique prefix so a host's generic .row, .avatar, etc. cannot match it.
const publicClasses = new Set([
	'shepherd', 'shepherd-page', 'host-btn', 'host-note', 'gate-card', 'primary', 'large',
]);

test('dashboard stylesheet uses namespaced internal classes', () => {
	const css = readFileSync(resolve(import.meta.dir, '../public/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
	const classes = [...css.matchAll(/\.([A-Za-z_][\w-]*)/g)].map((match) => match[1]!);
	expect(classes.filter((name) => !publicClasses.has(name) && !name.startsWith('sh-'))).toEqual([]);
});

test('literal classes in dashboard markup are namespaced or documented vendor/public classes', () => {
	for (const name of ['app.ts', 'shell.ts', 'settings.ts']) {
		const source = readFileSync(resolve(import.meta.dir, '../web', name), 'utf8');
		const classNames = [...source.matchAll(/class="([^"\n]*)"/g)].flatMap((match) => {
			// The markup uses template interpolations for state and severity.
			// Inspect the literal portions here; the dynamic branches are covered by
			// the stylesheet namespace check and the normal type/build checks.
			return match[1]!.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '').split(/\s+/).filter(Boolean);
		});
		expect(classNames.filter((className) => !publicClasses.has(className) && !className.startsWith('sh-') && !className.startsWith('fa-'))).toEqual([]);
	}
});

test('dashboard ID lookups for startup and mobile filters match the shell', () => {
	const app = readFileSync(resolve(import.meta.dir, '../web/app.ts'), 'utf8');
	const shell = readFileSync(resolve(import.meta.dir, '../web/shell.ts'), 'utf8');
	const ids = new Set([...shell.matchAll(/\bid\s*=\s*["']([\w-]+)["']/g)].map((m) => m[1]!));
	// Include typed lookups such as $<HTMLInputElement>('#q').
	const lookups = app.matchAll(/(?:\$|\.querySelector)(?:<[^>]+>)?\s*\(\s*['"`]#([\w-]+)['"`]/g);
	const targets = new Set([...lookups].map((m) => m[1]!));
	expect(targets.size).toBeGreaterThan(0);
	expect([...targets].filter((id) => !ids.has(id))).toEqual([]);
});
