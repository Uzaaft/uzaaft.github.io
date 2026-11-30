import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createServer } from 'vite';

test('Rush opens the blog reader while cat remains ordinary terminal output', async () => {
	const server = await createServer({
		server: { middlewareMode: true, hmr: false }
	});
	let shell;
	try {
		const { RushModule } = await server.ssrLoadModule('/src/lib/rush/module.ts');
		const { complete, normalizeCommandInput, RUSH_INIT_SCRIPT } = await server.ssrLoadModule(
			'/src/lib/shell/commands.ts'
		);
		const { parseShellOutput } = await server.ssrLoadModule('/src/lib/shell/effects.ts');
		const wasm = await readFile(new URL('../../../static/rush.wasm', import.meta.url));
		const loaded = await RushModule.load(`data:application/wasm;base64,${wasm.toString('base64')}`);
		assert.equal(loaded._tag, 'ok');
		const created = loaded.value.createShell();
		assert.equal(created._tag, 'ok');
		shell = created.value;
		const initialized = shell.evaluate(RUSH_INIT_SCRIPT);
		assert.equal(initialized._tag, 'ok');
		assert.equal(initialized.value.status, 0);

		const bobr = shell.evaluate('bobr');
		assert.equal(bobr._tag, 'ok');
		assert.equal(bobr.value.status, 0);
		assert.equal(bobr.value.stdout, 'kurwa\r\n');
		assert.equal(bobr.value.stderr, '');

		const { stripAnsi } = await server.ssrLoadModule('/src/lib/shell/ansi.ts');
		const profile = shell.evaluate('fastfetch');
		assert.equal(profile._tag, 'ok');
		assert.equal(profile.value.status, 0);
		const visible = stripAnsi(profile.value.stdout);
		assert.match(visible, /Uzair Aftab/);
		assert.match(visible, /Software engineer at Polymath/);
		assert.ok(visible.split(/\r?\n/).every((line) => line.length <= 31));
		for (const columns of [60, 59]) {
			const resized = shell.evaluate(`COLUMNS=${columns}; fastfetch`);
			assert.equal(resized.value.status, 0);
			const text = stripAnsi(resized.value.stdout);
			assert.equal(text.includes('_-----^__'), columns === 60);
			assert.match(text, /Software engineer at Polymath/);
			assert.ok(text.split(/\r?\n/).every((line) => line.length <= columns));
		}
		for (const uri of ['https://github.com/Uzaaft', 'https://www.linkedin.com/in/uzaaft', 'mailto:hi@uzaaft.me']) {
			assert.ok(profile.value.stdout.includes(`\x1b]8;;${uri}\x1b\\`));
		}

		for (const command of ['blog', 'open blog']) {
			const result = shell.evaluate(command);
			assert.equal(result._tag, 'ok');
			assert.equal(result.value.status, 0);
			assert.deepEqual(parseShellOutput(result.value.stdout), {
				bytes: '',
				effects: [{ kind: 'blog' }]
			});
		}
		const result = shell.evaluate('cat blog/hello-world.md');
		assert.equal(result._tag, 'ok');
		assert.equal(result.value.status, 0);
		const output = parseShellOutput(result.value.stdout);
		assert.deepEqual(output.effects, []);
		assert.match(output.bytes, /Hello World/);
		assert.match(output.bytes, /!\[Bobr\]\(\/bobr.gif\)/);

		// The size-optimized embed must retain shell state and virtual navigation.
		const unsetOldPwd = shell.evaluate('cd -').value;
		assert.equal(unsetOldPwd.status, 1);
		assert.match(stripAnsi(unsetOldPwd.stderr), /OLDPWD not set/);

		assert.equal(shell.evaluate('answer=37; cd /blog').value.status, 0);
		assert.equal(shell.evaluate('pwd').value.stdout, '/blog\n');
		assert.match(shell.evaluate('ls').value.stdout, /hello-world\.md/);
		assert.match(shell.evaluate('__site_prompt').value.stdout, /~\/blog/);

		// Parent traversal and sibling navigation must work on the virtual tree.
		assert.equal(shell.evaluate('cd ..').value.status, 0);
		assert.equal(shell.evaluate('pwd').value.stdout, '/\n');
		assert.equal(shell.evaluate('cd -').value.stdout, '/blog\n');
		assert.equal(shell.evaluate('cd ../projects').value.status, 0);
		assert.equal(shell.evaluate('pwd').value.stdout, '/projects\n');
		assert.match(shell.evaluate('ls').value.stdout, /libghostty-vt/);
		assert.equal(shell.evaluate('cd ~/blog/').value.status, 0);
		assert.equal(shell.evaluate('pwd').value.stdout, '/blog\n');

		// Files and missing paths must fail without mutating PWD.
		const nestedMissing = shell.evaluate('cd projects').value;
		assert.equal(nestedMissing.status, 1);
		assert.match(stripAnsi(nestedMissing.stderr), /No such file or directory/);
		assert.equal(shell.evaluate('pwd').value.stdout, '/blog\n');

		const notDir = shell.evaluate('cd hello-world.md').value;
		assert.equal(notDir.status, 1);
		assert.match(stripAnsi(notDir.stderr), /Not a directory/);

		const traverseFile = shell.evaluate('cd /about.md/..').value;
		assert.equal(traverseFile.status, 1);
		assert.match(stripAnsi(traverseFile.stderr), /Not a directory/);

		const traverseMissing = shell.evaluate('cd /nope/..').value;
		assert.equal(traverseMissing.status, 1);
		assert.match(stripAnsi(traverseMissing.stderr), /No such file or directory/);

		const tooMany = shell.evaluate('cd /blog /projects').value;
		assert.equal(tooMany.status, 1);
		assert.match(stripAnsi(tooMany.stderr), /too many arguments/);

		assert.equal(shell.evaluate('cd').value.status, 0);
		assert.equal(shell.evaluate('pwd').value.stdout, '/\n');

		// NBSP / Unicode spaces from keyboard layouts must normalize to ASCII space.
		assert.equal(normalizeCommandInput('ls\u00a0').trim(), 'ls');
		assert.equal(normalizeCommandInput('cd\u00a0blog\u202f').trim(), 'cd blog');
		assert.equal(shell.evaluate(normalizeCommandInput('ls\u00a0').trim()).value.status, 0);
		assert.match(shell.evaluate('ls projects').value.stdout, /libghostty-vt/);
		assert.match(shell.evaluate('ls -la blog').value.stdout, /hello-world\.md/);
		assert.equal(shell.evaluate('ls nope').value.status, 1);
		assert.equal(shell.evaluate(normalizeCommandInput('cd\u00a0blog\u00a0').trim()).value.status, 0);
		assert.equal(shell.evaluate('pwd').value.stdout, '/blog\n');
		assert.match(shell.evaluate('ls ..').value.stdout, /projects\//);
		assert.equal(shell.evaluate(normalizeCommandInput('cd\u00a0').trim()).value.status, 0);
		assert.equal(shell.evaluate('pwd').value.stdout, '/\n');

		// Tab completion must complete commands, paths, and open targets.
		assert.deepEqual(complete('l'), { kind: 'single', input: 'ls ' });
		assert.deepEqual(complete('ls p'), { kind: 'single', input: 'ls projects/' });
		assert.deepEqual(complete('ls\u00a0p'), { kind: 'single', input: 'ls projects/' });
		assert.deepEqual(complete('cd b'), { kind: 'single', input: 'cd blog/' });
		assert.deepEqual(complete('cd ../p', '/blog'), { kind: 'single', input: 'cd ../projects/' });
		assert.deepEqual(complete('cat a'), { kind: 'single', input: 'cat about.md' });
		assert.deepEqual(complete('cat b'), { kind: 'single', input: 'cat blog/' });
		assert.deepEqual(complete('cat blog/h'), { kind: 'single', input: 'cat blog/hello-world.md' });
		assert.deepEqual(complete('cat h', '/blog'), { kind: 'single', input: 'cat hello-world.md' });
		assert.deepEqual(complete('open g'), { kind: 'single', input: 'open github' });
		assert.deepEqual(complete('cd '), { kind: 'many', matches: ['blog/', 'projects/'], input: undefined });
		assert.equal(shell.evaluate('printf "%s" "$((answer + 5))"').value.stdout, '42');
		assert.equal(shell.evaluate('missing_command').value.status, 127);

		assert.equal(shell.evaluate('printf "%s:%04d:%x" kept 23 42').value.stdout, 'kept:0023:2a');
		for (const conversion of ['f', 'F', 'e', 'E', 'g', 'G', 'a', 'A']) {
			const disabled = shell.evaluate(`printf '%${conversion}' 1.25`).value;
			assert.notEqual(disabled.status, 0);
			assert.equal(disabled.stdout, '');
			assert.match(disabled.stderr, /floating-point conversions disabled/);
		}
		for (const command of ['history', 'fc', 'z']) {
			assert.notEqual(shell.evaluate(`command -v ${command}`).value.status, 0);
			assert.equal(shell.evaluate(command).value.status, 127);
			assert.equal(shell.evaluate(`command ${command}`).value.status, 127);
		}
	} finally {
		shell?.dispose();
		await server.close();
	}
});
