import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';

/** Builds a throw-away repository with a remote, then runs suite.ts inside an isolated VS Code. Set VSCODE_PATH to use an installed one. */
async function main() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(process.env.GITELLIGENT_TMP ?? os.tmpdir(), 'gitelligent-')));
  const repo = path.join(base, 'repo');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(base, 'remote.git')]);
  git('init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 'Test Person'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.hooksPath', '.git/hooks']]) git('config', k, v);
  fs.writeFileSync(path.join(repo, 'Program.cs'), '﻿class Program\r\n{\r\n    static void Main() { }\r\n}\r\n');
  git('add', '.'); git('commit', '-q', '-m', 'First');
  git('remote', 'add', 'origin', path.join(base, 'remote.git'));
  git('push', '-q', '-u', 'origin', 'main');
  try {
    await runTests({
      vscodeExecutablePath: process.env.VSCODE_PATH,
      extensionDevelopmentPath: path.resolve(__dirname, '../../..'),
      extensionTestsPath: path.resolve(__dirname, 'suite.js'),
      launchArgs: [repo, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes',
        '--user-data-dir', path.join(base, 'user'), '--extensions-dir', path.join(base, 'ext')],
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
main().catch(e => { console.error(e); process.exit(1); });
