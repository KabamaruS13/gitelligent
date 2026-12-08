import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Git } from '../../src/git';
import { isUncommitted, parseStatus, unquote } from '../../src/parsers';

let dir: string;
let git: Git;
const write = (name: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
};
const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8');
const exists = (name: string) => fs.existsSync(path.join(dir, name));
const summary = async () => Object.fromEntries((await git.status()).changes.map(c => [c.path, c.kind]));
const pick = async (...names: string[]) => (await git.status()).changes.filter(c => names.includes(c.path));
const filesInHead = async () => (await git.commitFiles((await git.logCommits({ limit: 1 }))[0])).map(f => `${f.status} ${f.path}`).sort();
async function commitAll(message: string) {
  await git.commit({ message, files: (await git.status()).changes });
}

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gitelligent-')));
  git = new Git(dir);
  await git.exec(['init', '-q', '-b', 'main']);
  for (const [k, v] of [['user.name', 'Test Person'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.hooksPath', '.git/hooks']]) {
    await git.exec(['config', k, v]);
  }
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('first commit in an empty repository, with awkward file names', async () => {
  write('a b.txt', '1\n');
  write('*.txt', 'star\n');
  write('ünï/çode.txt', 'x\n');
  const status = await git.status();
  assert.equal(status.head, undefined);
  assert.equal(status.branch, 'main');
  await git.commit({ message: '# not a comment\n\nbody', files: await pick('*.txt', 'ünï/çode.txt') });
  assert.equal(await git.lastCommitMessage(), '# not a comment\n\nbody');
  // '*.txt' is taken literally, so 'a b.txt' stays out
  assert.deepEqual(await summary(), { 'a b.txt': 'untracked' });
});

test('commits only the selected files even when others are staged', async () => {
  write('a', '1\n'); write('b', '1\n'); await commitAll('init');
  write('a', '2\n'); write('b', '2\n');
  await git.add(['b']);
  await git.commit({ message: 'only a', files: await pick('a') });
  assert.deepEqual(await filesInHead(), ['M a']);
  assert.deepEqual(await summary(), { b: 'modified' });
});

test('commits deletions, staged deletions and renames', async () => {
  write('gone', '1\n'); write('rm', '2\n'); write('old', 'some longer content\nto detect\nthe rename\n'); await commitAll('init');
  fs.rmSync(path.join(dir, 'gone'));
  await git.exec(['rm', '-q', 'rm']);
  await git.exec(['mv', 'old', 'new']);
  assert.deepEqual(await summary(), { gone: 'deleted', rm: 'deleted', new: 'renamed' });
  await commitAll('changes');
  assert.deepEqual(await filesInHead(), ['D gone', 'D rm', 'R new']);
  assert.deepEqual(await summary(), {});
});

test('a failing hook leaves new files unversioned', async () => {
  write('a', '1\n'); await commitAll('init');
  write('.git/hooks/pre-commit', '#!/bin/sh\necho nope >&2\nexit 1\n');
  fs.chmodSync(path.join(dir, '.git/hooks/pre-commit'), 0o755);
  write('a', '2\n'); write('n', 'new\n');
  await assert.rejects(git.commit({ message: 'x', files: await pick('a', 'n') }), /nope/);
  assert.deepEqual(await summary(), { a: 'modified', n: 'untracked' });
  assert.equal(read('n'), 'new\n');
});

test('amend rewords without taking staged changes, and can add files', async () => {
  write('a', '1\n'); await commitAll('init');
  write('a', '2\n'); await git.add(['a']);
  await git.commit({ message: 'reworded', files: [], amend: true });
  assert.equal(await git.lastCommitMessage(), 'reworded');
  assert.deepEqual(await summary(), { a: 'modified' });
  await git.commit({ message: 'with a', files: await pick('a'), amend: true });
  assert.equal((await git.logCommits({ limit: 10 })).length, 1);
  assert.equal(await git.show('HEAD', 'a'), '2\n');
});

test('rollback restores tracked files and keeps added ones on disk', async () => {
  write('m', '1\n'); write('d', '1\n'); write('r', 'rename me please\n'); write('keep', '1\n'); await commitAll('init');
  write('m', '2\n'); await git.add(['m']); write('m', '3\n');
  fs.rmSync(path.join(dir, 'd'));
  await git.exec(['mv', 'r', 'r2']);
  write('n', 'new\n'); await git.add(['n']); write('n', 'newer\n');
  write('keep', '2\n');
  await git.rollback(await pick('m', 'd', 'r2', 'n'));
  assert.deepEqual(await summary(), { n: 'untracked', keep: 'modified' });
  assert.equal(read('m'), '1\n');
  assert.equal(read('n'), 'newer\n');
  assert.ok(exists('d') && exists('r') && !exists('r2'));
});

test('removed from index but still on disk is one modified file', async () => {
  write('a', '1\n'); await commitAll('init');
  await git.exec(['rm', '-q', '--cached', 'a']);
  write('a', '2\n');
  assert.deepEqual(await summary(), { a: 'modified' });
  await commitAll('again');
  assert.equal(await git.show('HEAD', 'a'), '2\n');
});

test('merge conflict: detect, resolve, commit; and abort', async () => {
  write('a', 'base\n'); await commitAll('init');
  await git.createBranch('feature', 'main', true);
  write('a', 'feature\n'); await commitAll('feature');
  const main = (await git.branches()).find(b => b.name === 'main')!;
  await git.switchTo(main, await git.branches());
  write('a', 'main\n'); await commitAll('main');
  await assert.rejects(git.merge('feature'));
  assert.equal(await git.operation(), 'merge');
  assert.deepEqual(await summary(), { a: 'conflict' });
  await git.abort('merge');
  assert.equal(await git.operation(), undefined);
  await assert.rejects(git.merge('feature'));
  write('a', 'both\n'); await git.add(['a']);
  await git.commit({ message: 'merged', files: await pick('a') });
  assert.equal((await git.logCommits({ limit: 1 }))[0].parents.length, 2);
  assert.equal(await git.operation(), undefined);
});

test('smart checkout carries local changes over', async () => {
  write('a', '1\n2\n3\n4\n5\n6\n7\n8\n9\n'); await commitAll('init');
  await git.createBranch('other', 'main', true);
  write('a', 'ONE\n2\n3\n4\n5\n6\n7\n8\n9\n'); await commitAll('other');
  await git.exec(['switch', '-q', 'main']);
  write('a', '1\n2\n3\n4\n5\n6\n7\n8\nNINE\n');
  const all = await git.branches();
  const other = all.find(b => b.name === 'other')!;
  await assert.rejects(git.switchTo(other, all), /would be overwritten/);
  assert.equal(await git.withStash('smart', () => git.switchTo(other, all)), true);
  assert.equal(read('a'), 'ONE\n2\n3\n4\n5\n6\n7\n8\nNINE\n');
  assert.equal((await git.stashes()).length, 0);
});

test('remote branches, upstream and unpushed commits', async () => {
  write('a', '1\n'); await commitAll('init');
  const bare = path.join(dir, '.git', 'test-remote.git');
  await git.exec(['init', '-q', '--bare', '-b', 'main', bare]);
  await git.exec(['remote', 'add', 'origin', bare]);
  assert.equal((await git.unpushed(undefined, 10)).length, 1);
  await git.exec(['push', '-q', '-u', 'origin', 'main:trunk']);
  assert.equal(await git.isHeadPushed(), true);
  write('a', '2\n'); await commitAll('second');
  assert.equal(await git.isHeadPushed(), false);
  const [main, remote] = await git.branches();
  assert.deepEqual([main.upstream, main.upstreamRemote, main.upstreamBranch, main.ahead, main.behind], ['origin/trunk', 'origin', 'trunk', 1, 0]);
  assert.deepEqual([remote.name, remote.remote], ['origin/trunk', 'origin']);
  assert.deepEqual((await git.unpushed('origin/trunk', 10)).map(c => c.subject), ['second']);
  await git.switchTo(remote, await git.branches());
  assert.equal((await git.status()).branch, 'trunk');
});

test('log: text filter and history across a rename', async () => {
  write('old.txt', 'line one\nline two\nline three\n'); await commitAll('Add file');
  await git.exec(['mv', 'old.txt', 'new.txt']); await commitAll('Rename file');
  write('other', 'x'); await commitAll('Something [else]');
  assert.deepEqual((await git.logCommits({ limit: 10, path: 'new.txt' })).map(c => c.subject), ['Rename file', 'Add file']);
  assert.deepEqual((await git.logCommits({ limit: 10, text: '[ELSE]' })).map(c => c.subject), ['Something [else]']);
  assert.equal((await git.logCommits({ limit: 2 })).length, 2);
  assert.deepEqual((await git.logCommits({ limit: 1 }))[0].refs, ['HEAD -> main']);
});

test('blame: commits, previous revision, rename and unsaved text', async () => {
  write('sub/old.cs', 'one\ntwo\nthree\nfour\n'); await commitAll('first');
  await git.exec(['mv', 'sub/old.cs', 'sub/new.cs']); await commitAll('rename');
  write('sub/new.cs', 'one\nTWO\nthree\nfour\n'); await commitAll('second');
  const saved = await git.blame('new.cs', { cwd: path.join(dir, 'sub') });
  assert.deepEqual(saved.lines.map(l => l.commit.summary), ['first', 'second', 'first', 'first']);
  assert.equal(saved.lines[0].path, 'sub/old.cs');
  assert.equal(saved.lines[1].commit.author, 'Test Person');
  assert.equal(saved.lines[1].previous?.path, 'sub/new.cs');
  assert.equal(await git.show(saved.lines[1].previous!.sha, 'sub/new.cs'), 'one\ntwo\nthree\nfour\n');

  const unsaved = await git.blame('sub/new.cs', { contents: 'zero\none\nTWO\nthree\nfour\n' });
  assert.deepEqual(unsaved.lines.map(l => isUncommitted(l.commit.sha)), [true, false, false, false, false]);
  const old = await git.blame('sub/new.cs', { ref: saved.lines[1].previous!.sha });
  assert.deepEqual(old.lines.map(l => l.commit.summary), ['first', 'first', 'first', 'first']);
});

test('stashes are checked before they are dropped', async () => {
  write('a', '1\n'); await commitAll('init');
  write('a', '2\n'); await git.stashPush('first', false);
  const [first] = await git.stashes();
  assert.match(first.message, /first/);
  write('a', '3\n'); await git.stashPush('second', false);
  await assert.rejects(git.stashRun('drop', first), /has changed/);
  await git.stashRun('pop', (await git.stashes())[0]);
  assert.equal(read('a'), '3\n');
  assert.equal((await git.stashes()).length, 1);
});

test('parsers: detached head and quoted names', () => {
  const s = parseStatus('# branch.oid abc\0# branch.head (detached)\0? x y\0');
  assert.deepEqual([s.head, s.branch, s.changes[0].path], ['abc', undefined, 'x y']);
  assert.equal(unquote('"a\\tb\\"\\303\\274"'), 'a\tb"ü');
  assert.equal(unquote('plain'), 'plain');
});
