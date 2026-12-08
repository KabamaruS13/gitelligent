import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import {
  Blame, Branch, ChangedFile, Commit, FileChange, Stash, Status,
  LOG_FORMAT, REF_FORMAT, STASH_FORMAT,
  parseBlame, parseBranches, parseLog, parseNameStatus, parseStashes, parseStatus,
} from './parsers';

export class GitError extends Error {
  constructor(readonly args: readonly string[], readonly exitCode: number | null, readonly stdout: string, readonly stderr: string) {
    super((stderr.trim() || stdout.trim() || `git ${args[0]} failed with exit code ${exitCode}`));
  }
}

export type Operation = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

interface ExecOptions {
  input?: string | Buffer;
  cwd?: string;
  /** Read-only commands must not take the index lock, or they would trigger file watchers and race with other tools. */
  readOnly?: boolean;
}

export interface LogQuery {
  ref?: string;
  path?: string;
  text?: string;
  limit: number;
}

const nul = (paths: readonly string[]) => paths.map(p => p + '\0').join('');
const PATHS_FROM_STDIN = ['--pathspec-from-file=-', '--pathspec-file-nul'];

/** Every path git must be told about for this change: a rename also touches its old path. */
function pathsOf(files: readonly FileChange[]): string[] {
  return files.flatMap(f => (f.kind === 'renamed' && f.origPath ? [f.origPath, f.path] : [f.path]));
}

/** Thin wrapper over the git command line for one repository. Knows nothing about VS Code. */
export class Git {
  constructor(readonly root: string, private readonly gitPath = 'git', private readonly log: (line: string) => void = () => {}) {}

  execRaw(args: string[], options: ExecOptions = {}): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const child = spawn(this.gitPath, args, {
        cwd: options.cwd ?? this.root,
        env: {
          ...process.env,
          LC_ALL: 'en_US.UTF-8', LANGUAGE: 'en', // error texts are matched in a few places
          GIT_TERMINAL_PROMPT: '0',
          GIT_EDITOR: 'true',
          GIT_PAGER: 'cat',
          ...(options.readOnly ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
        },
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on('data', d => out.push(d));
      child.stderr.on('data', d => err.push(d));
      child.on('error', reject);
      child.on('close', code => {
        const stdout = Buffer.concat(out);
        const stderr = Buffer.concat(err).toString('utf8');
        if (!options.readOnly || code !== 0) {
          this.log(`> git ${args.join(' ')} [${Date.now() - started}ms, exit ${code}]`);
          if (stderr.trim()) this.log(stderr.trimEnd());
        }
        if (code === 0) resolve(stdout);
        else reject(new GitError(args, code, stdout.toString('utf8'), stderr));
      });
      child.stdin.on('error', () => { /* git exited before reading all input; 'close' reports why */ });
      child.stdin.end(options.input ?? '');
    });
  }

  async exec(args: string[], options?: ExecOptions): Promise<string> {
    return (await this.execRaw(args, options)).toString('utf8');
  }

  private read(args: string[], options: ExecOptions = {}): Promise<string> {
    return this.exec(args, { ...options, readOnly: true });
  }

  // --- State -------------------------------------------------------------

  async status(): Promise<Status> {
    return parseStatus(await this.read(['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']));
  }

  async operation(): Promise<Operation | undefined> {
    const dir = (await this.read(['rev-parse', '--absolute-git-dir'])).trimEnd();
    const has = (name: string) => existsSync(path.join(dir, name));
    if (has('rebase-merge') || has('rebase-apply')) return 'rebase';
    if (has('MERGE_HEAD')) return 'merge';
    if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
    if (has('REVERT_HEAD')) return 'revert';
    return undefined;
  }

  /** Changes whenever any branch, tag, stash or HEAD moves. */
  async refsFingerprint(): Promise<string> {
    return this.read(['show-ref', '--head']).catch(() => '');
  }

  // --- Committing --------------------------------------------------------

  /**
   * Commits exactly the given files with their content on disk, whatever is in the index.
   * While a merge (or similar) is in progress git forbids that, so there the files are
   * staged and the whole index is committed.
   */
  async commit(options: { message: string; files: readonly FileChange[]; amend?: boolean }): Promise<void> {
    const { message, files, amend } = options;
    const base = ['commit', ...(amend ? ['--amend'] : []), `--message=${message}`];

    if (await this.operation()) {
      await this.add(files.filter(f => f.kind === 'untracked' || f.y !== '.').map(f => f.path));
      await this.exec(base);
      return;
    }
    if (!files.length) {
      if (!amend) throw new Error('Select at least one file to commit.');
      await this.exec([...base, '--only']);
      return;
    }
    const untracked = files.filter(f => f.kind === 'untracked').map(f => f.path);
    if (untracked.length) {
      await this.exec(['--literal-pathspecs', 'add', '--intent-to-add', ...PATHS_FROM_STDIN], { input: nul(untracked) });
    }
    try {
      await this.exec(['--literal-pathspecs', ...base, '--only', ...PATHS_FROM_STDIN], { input: nul(pathsOf(files)) });
    } catch (e) {
      // For example a failing pre-commit hook: leave new files unversioned, as they were.
      if (untracked.length) await this.untrack(untracked).catch(() => {});
      throw e;
    }
  }

  async add(paths: readonly string[]): Promise<void> {
    if (paths.length) await this.exec(['--literal-pathspecs', 'add', '-A', ...PATHS_FROM_STDIN], { input: nul(paths) });
  }

  private async untrack(paths: readonly string[]): Promise<void> {
    await this.exec(['--literal-pathspecs', 'rm', '--cached', '-f', '-q', ...PATHS_FROM_STDIN], { input: nul(paths) });
  }

  async lastCommitMessage(): Promise<string> {
    return (await this.read(['log', '-1', '--format=%B'])).trimEnd();
  }

  async isHeadPushed(): Promise<boolean> {
    return this.read(['merge-base', '--is-ancestor', 'HEAD', '@{upstream}']).then(() => true, () => false);
  }

  /** Puts files back to HEAD. Newly added files are kept on disk and become unversioned again. */
  async rollback(files: readonly FileChange[]): Promise<void> {
    const added = files.filter(f => f.kind === 'added').map(f => f.path);
    const tracked = files.filter(f => f.kind === 'modified' || f.kind === 'deleted' || f.kind === 'renamed');
    if (added.length) await this.untrack(added);
    if (tracked.length) {
      await this.exec(['--literal-pathspecs', 'restore', '--source=HEAD', '--staged', '--worktree', ...PATHS_FROM_STDIN],
        { input: nul(pathsOf(tracked)) });
    }
  }

  async abort(operation: Operation): Promise<void> {
    await this.exec([operation, '--abort']);
  }

  async continueOperation(operation: Operation): Promise<void> {
    await this.exec([operation, '--continue']);
  }

  // --- Branches ----------------------------------------------------------

  async branches(): Promise<Branch[]> {
    return parseBranches(await this.read(['for-each-ref', `--format=${REF_FORMAT}`, 'refs/heads', 'refs/remotes']));
  }

  async remotes(): Promise<string[]> {
    return (await this.read(['remote'])).split('\n').filter(Boolean);
  }

  async switchTo(branch: Branch, locals: readonly Branch[]): Promise<void> {
    if (!branch.remote) {
      await this.exec(['switch', branch.name]);
      return;
    }
    const local = branch.name.slice(branch.remote.length + 1);
    await this.exec(locals.some(b => !b.remote && b.name === local)
      ? ['switch', local]
      : ['switch', '--track', '-c', local, branch.name]);
  }

  /** Stash, run, unstash. Resolves to false when the stash could not be re-applied cleanly (git then keeps it). */
  async withStash(message: string, action: () => Promise<void>): Promise<boolean> {
    const before = await this.read(['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => '');
    await this.exec(['stash', 'push', '--include-untracked', '-m', message]);
    const after = await this.read(['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => '');
    const stashed = before !== after;
    try {
      await action();
    } catch (e) {
      if (stashed) await this.exec(['stash', 'pop', '--index']);
      throw e;
    }
    return stashed ? this.exec(['stash', 'pop']).then(() => true, () => false) : true;
  }

  async createBranch(name: string, from: string, checkout: boolean): Promise<void> {
    await this.exec(checkout ? ['switch', '--no-track', '-c', name, from] : ['branch', '--no-track', name, from]);
  }

  async renameBranch(from: string, to: string): Promise<void> {
    await this.exec(['branch', '-m', from, to]);
  }

  async deleteBranch(name: string, force: boolean): Promise<void> {
    await this.exec(['branch', force ? '-D' : '-d', name]);
  }

  async isValidBranchName(name: string): Promise<boolean> {
    return this.read(['check-ref-format', '--branch', name]).then(() => true, () => false);
  }

  async merge(ref: string): Promise<void> {
    await this.exec(['merge', '--no-edit', '--autostash', ref]);
  }

  async rebase(onto: string): Promise<void> {
    await this.exec(['rebase', '--autostash', onto]);
  }

  // --- History -----------------------------------------------------------

  async logCommits(query: LogQuery): Promise<Commit[]> {
    const args = ['log', '-z', `--format=${LOG_FORMAT}`, `--max-count=${query.limit}`];
    if (query.text) args.push('--regexp-ignore-case', '--fixed-strings', `--grep=${query.text}`);
    if (query.path) args.push('--follow');
    args.push(query.ref ?? 'HEAD', '--');
    if (query.path) args.push(query.path);
    return parseLog(await this.read(args));
  }

  /** Commits on HEAD that the given ref does not have; without a ref, those on no remote at all. */
  async unpushed(upstream: string | undefined, limit: number): Promise<Commit[]> {
    return parseLog(await this.read(['log', '-z', `--format=${LOG_FORMAT}`, `--max-count=${limit}`, 'HEAD',
      ...(upstream ? [`^${upstream}`] : ['--not', '--remotes']), '--']));
  }

  async commitInfo(sha: string): Promise<{ commit: Commit; message: string }> {
    const [commit] = parseLog(await this.read(['log', '-1', '-z', `--format=${LOG_FORMAT}`, sha, '--']));
    const message = (await this.read(['log', '-1', '--format=%B', sha, '--'])).trimEnd();
    return { commit, message };
  }

  /** Files changed by a commit, compared with its first parent. */
  async commitFiles(commit: Pick<Commit, 'sha' | 'parents'>): Promise<ChangedFile[]> {
    const base = ['diff-tree', '-r', '-M', '-z', '--name-status', '--no-commit-id'];
    const parent = commit.parents[0];
    return parseNameStatus(await this.read(parent ? [...base, parent, commit.sha] : [...base, '--root', commit.sha]));
  }

  async cherryPick(sha: string): Promise<void> {
    await this.exec(['cherry-pick', sha]);
  }

  async revert(sha: string): Promise<void> {
    await this.exec(['revert', '--no-edit', sha]);
  }

  async reset(sha: string, mode: 'soft' | 'mixed' | 'hard'): Promise<void> {
    await this.exec(['reset', `--${mode}`, sha]);
  }

  async show(ref: string, file: string): Promise<string> {
    const text = await this.read(['show', '--textconv', `${ref}:${file}`]);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // VS Code strips the BOM from files on disk too
  }

  // --- Blame -------------------------------------------------------------

  /** `contents` is the unsaved editor text; `ref` annotates an old revision instead of the working copy. */
  async blame(file: string, options: { ref?: string; contents?: string | Buffer; ignoreWhitespace?: boolean; cwd?: string } = {}): Promise<Blame> {
    const args = ['-c', 'core.quotePath=false', 'blame', '--porcelain'];
    if (options.ignoreWhitespace) args.push('-w');
    if (options.contents !== undefined) args.push('--contents', '-');
    if (options.ref) args.push(options.ref);
    args.push('--', file);
    return parseBlame(await this.read(args, { input: options.contents, cwd: options.cwd }));
  }

  // --- Stashes -----------------------------------------------------------

  async stashes(): Promise<Stash[]> {
    return parseStashes(await this.read(['stash', 'list', '-z', `--format=${STASH_FORMAT}`]));
  }

  async stashPush(message: string, includeUntracked: boolean): Promise<void> {
    await this.exec(['stash', 'push', ...(includeUntracked ? ['--include-untracked'] : []), ...(message ? ['-m', message] : [])]);
  }

  /** Stashes are addressed by position, so first make sure the position still holds the stash the user picked. */
  async stashRun(action: 'apply' | 'pop' | 'drop', stash: Stash): Promise<void> {
    const sha = (await this.read(['rev-parse', '-q', '--verify', stash.name]).catch(() => '')).trim();
    if (sha !== stash.sha) throw new Error('The list of stashes has changed. Please try again.');
    await this.exec(['stash', action, stash.name]);
  }
}
