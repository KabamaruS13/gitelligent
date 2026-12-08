import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { activate } from '../../src/extension';

type Api = NonNullable<Awaited<ReturnType<typeof activate>>>;

async function until<T>(what: string, check: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Answers every modal question with the given button and records the questions. */
function answer(button?: string): string[] {
  const asked: string[] = [];
  (vscode.window as any).showWarningMessage = async (message: string, ...rest: any[]) => {
    asked.push(message);
    return rest.includes(button) ? button : undefined;
  };
  return asked;
}

export async function run(): Promise<void> {
  const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const file = path.join(root, 'Program.cs');
  const errors: string[] = [];
  (vscode.window as any).showErrorMessage = async (m: string) => { errors.push(m); };

  const extension = vscode.extensions.all.find(e => e.packageJSON.name === 'gitelligent')!;
  const { model, actions, annotator, log } = await extension.activate() as Api;
  const step = async (name: string, body: () => Promise<void>) => {
    await body();
    assert.deepEqual(errors, [], name);
    console.log(`  ✔ ${name}`);
  };

  await step('finds the repository', async () => {
    const state = await until('state', () => model.state);
    assert.equal(state.status.branch, 'main');
  });

  await step('every command in the manifest is registered', async () => {
    const known = new Set(await vscode.commands.getCommands());
    for (const { command } of extension.packageJSON.contributes.commands) assert.ok(known.has(command), command);
  });

  await step('annotates a CRLF file with a byte order mark, saved and unsaved', async () => {
    const editor = await vscode.window.showTextDocument(vscode.Uri.file(file));
    await vscode.commands.executeCommand('gitelligent.annotate');
    assert.equal(annotator.lineInfo(editor.document, 0)?.line.commit.summary, 'First');
    await editor.edit(e => e.insert(new vscode.Position(2, 0), '    // new\r\n'));
    const info = await until('new annotation', () => annotator.lineInfo(editor.document, 2));
    assert.match(info.line.commit.sha, /^0+$/);
    for (const line of [0, 1, 3, 4]) assert.equal(annotator.lineInfo(editor.document, line)?.line.commit.summary, 'First', `line ${line}`);
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', editor.document.uri, new vscode.Position(0, 0));
    assert.ok(hovers.some(h => h.contents.some(c => (c as vscode.MarkdownString).value?.includes('gitelligent.showCommit'))));
  });

  await step('commits the selected file, saving it first', async () => {
    fs.writeFileSync(path.join(root, 'other.txt'), 'x\n');
    const result = await actions.commit({ paths: ['Program.cs'], message: 'Second', amend: false });
    assert.deepEqual(result, { needsForce: false });
    assert.equal(git('show', '--name-only', '--format=%s', 'HEAD'), 'Second\n\nProgram.cs');
    await until('unversioned file', () => model.state?.status.changes.map(c => c.path).join() === 'other.txt');
    assert.equal(model.state?.status.ahead, 1);
    const doc = vscode.window.activeTextEditor!.document;
    await until('updated annotation', () => annotator.lineInfo(doc, 2)?.line.commit.summary === 'Second');
  });

  await step('annotates the previous revision', async () => {
    const { line, git: g } = annotator.lineInfo(vscode.window.activeTextEditor!.document, 2)!;
    await annotator.annotatePrevious(g.root, line.previous!.sha, line.previous!.path, 2);
    const doc = vscode.window.activeTextEditor!.document;
    assert.equal(doc.uri.scheme, 'gitelligent');
    assert.ok(doc.getText().startsWith('class Program'));
    assert.equal(annotator.lineInfo(doc, 2)?.line.commit.summary, 'First');
  });

  await step('asks, then pushes', async () => {
    const asked = answer('Push');
    await actions.push({ ask: true });
    assert.deepEqual(asked, ['Push "main" to origin/main?']);
    assert.equal(git('rev-parse', 'origin/main'), git('rev-parse', 'HEAD'));
  });

  await step('a declined amend of a pushed commit changes nothing', async () => {
    const before = git('rev-parse', 'HEAD');
    answer(undefined);
    assert.equal(await actions.commit({ paths: [], message: 'Changed', amend: true }), undefined);
    assert.equal(git('rev-parse', 'HEAD'), before);
  });

  await step('a rejected push can be merged and pushed', async () => {
    const other = path.join(path.dirname(root), 'clone');
    execFileSync('git', ['clone', '-q', path.join(path.dirname(root), 'remote.git'), other]);
    fs.writeFileSync(path.join(other, 'theirs.txt'), 'theirs\n');
    execFileSync('git', ['add', '.'], { cwd: other });
    execFileSync('git', ['-c', 'user.name=Other', '-c', 'user.email=o@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'Theirs'], { cwd: other });
    execFileSync('git', ['push', '-q'], { cwd: other, stdio: 'pipe' });
    await actions.commit({ paths: ['other.txt'], message: 'Mine', amend: false });
    const asked = answer('Merge and Push');
    await actions.push({ ask: false });
    assert.equal(asked.length, 1);
    assert.ok(fs.existsSync(path.join(root, 'theirs.txt')));
    assert.equal(git('rev-parse', 'origin/main'), git('rev-parse', 'HEAD'));
  });

  await step('log, filter, file history and commit diff', async () => {
    await vscode.commands.executeCommand('gitelligent.fileHistory', vscode.Uri.file(file));
    const nodes = await log.getChildren();
    assert.deepEqual(nodes.map(n => 'commit' in n && n.commit.subject), ['Second', 'First']);
    await vscode.commands.executeCommand('gitelligent.log.showCommit', nodes[0]);
    await until('multi diff tab', () => vscode.window.tabGroups.activeTabGroup.activeTab?.label.includes('Second'));
    log.clearFilter();
    assert.equal((await log.getChildren()).length, 5);
  });

  await step('rollback', async () => {
    fs.writeFileSync(path.join(root, 'other.txt'), 'changed\n');
    await model.refresh();
    answer('Rollback');
    await actions.rollback(model.state!.status.changes);
    assert.equal(fs.readFileSync(path.join(root, 'other.txt'), 'utf8'), 'x\n');
  });
}
