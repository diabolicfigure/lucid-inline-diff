// Starts VS Code with the extension and runs test/e2e/suite.ts inside it.
//   npm run test:e2e
// Uses the VS Code in VSCODE_PATH, else the one in /Applications on macOS, else downloads
// the latest stable build. It runs with its own empty profile and a temporary folder, so
// your own settings, extensions and files are not touched.
import { runTests } from '@vscode/test-electron';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const mac = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
const exe = process.env.VSCODE_PATH || (process.platform === 'darwin' && existsSync(mac) ? mac : undefined);

// Once with the proposed API on (the full suite), once with it off (the fallback checks).
for (const api of [true, false]) {
	const workspace = await mkdtemp(join(tmpdir(), 'lucid-e2e-ws-'));
	const profile = await mkdtemp(join(tmpdir(), 'lucid-e2e-profile-'));
	try {
		await runTests({
			...(exe ? { vscodeExecutablePath: exe } : { version: 'stable' }),
			extensionDevelopmentPath: root,
			extensionTestsPath: join(root, 'out-e2e', 'suite.js'),
			extensionTestsEnv: api ? {} : { LUCID_E2E_NO_API: '1' },
			launchArgs: [
				workspace,
				...(api ? ['--enable-proposed-api=caspian1000-dev.lucid-inline-diff'] : []),
				'--disable-extensions',
				'--disable-workspace-trust',
				'--skip-welcome',
				'--skip-release-notes',
				`--user-data-dir=${profile}`,
			],
		});
	} catch (err) {
		console.error(err instanceof Error ? err.message : err);
		process.exitCode = 1;
	} finally {
		await rm(workspace, { recursive: true, force: true });
		await rm(profile, { recursive: true, force: true });
	}
}
