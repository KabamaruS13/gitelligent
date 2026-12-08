import * as path from 'node:path';
import * as vscode from 'vscode';
import { GitError } from './git';
import { Model, RepoState } from './model';
import { Branch, Commit, FileChange, Stash } from './parsers';
import { shortSha } from './revisions';

const config = () => vscode.workspace.getConfiguration('gitelligent');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const errorText = (e: unknown) => {
  const extra = (e as { stderr?: unknown })?.stderr; // errors of the built-in extension carry git's output here
  return `${typeof extra === 'string' && extra.trim() ? extra.trim() : e instanceof Error ? e.message : String(e)}`;
};

async function confirm(message: string, action: string, detail?: string): Promise<boolean> {
  return await vscode.window.showWarningMessage(message, { modal: true, detail }, action) === action;
}

/** Everything that changes the repository, with the questions and error messages around it. */
export class Actions {
  private busy = false;

  constructor(private readonly model: Model) {}

  /** Runs one operation at a time, with progress in the side bar, then refreshes. Returns whether it succeeded. */
  async run(title: string, action: (state: RepoState) => Promise<void>): Promise<boolean> {
    const state = this.model.state;
    if (!state) {
      void vscode.window.showWarningMessage('Open a folder that contains a Git repository first.');
      return false;
    }
    if (this.busy) {
      void vscode.window.showInformationMessage('Another Git operation is still running.');
      return false;
    }
    this.busy = true;
    try {
      await vscode.window.withProgress({ location: { viewId: 'gitelligent.commit' }, title }, () => action(state));
      return true;
    } catch (e) {
      await this.model.refresh(true);
      this.reportFailure(title, e);
      return false;
    } finally {
      this.busy = false;
      await this.model.refresh(true);
    }
  }

  private reportFailure(title: string, e: unknown): void {
    const state = this.model.state;
    const conflicts = state?.status.changes.filter(c => c.kind === 'conflict').length ?? 0;
    if (conflicts && e instanceof GitError) {
      void vscode.window.showWarningMessage(
        `${title}: ${plural(conflicts, 'file')} with conflicts. Resolve them in the Commit view, then continue.`);
      void vscode.commands.executeCommand('gitelligent.commit.focus');
      return;
    }
    const text = errorText(e);
    this.model.output.appendLine(`${title} failed: ${text}`);
    const firstLines = text.split('\n').filter(Boolean).slice(0, 3).join(' ');
    void vscode.window.showErrorMessage(`${title} failed: ${firstLines}`, 'Show Output')
      .then(choice => { if (choice) this.model.output.show(); });
  }

  // --- Commit --------------------------------------------------------------

  /** Returns undefined when nothing was committed, else whether pushing the result needs force. */
  async commit(request: { paths: string[]; message: string; amend: boolean }): Promise<{ needsForce: boolean } | undefined> {
    let needsForce = false;
    let done = false;
    await this.run('Commit', async ({ git, api }) => {
      if (request.amend && await git.isHeadPushed()) {
        if (!await confirm('The last commit has already been pushed. Amend it anyway?', 'Amend',
          'Your branch will then differ from the remote one, and pushing it will need a force push.')) return;
        needsForce = true;
      }
      const wanted = new Set(request.paths);
      const root = api.rootUri.fsPath;
      for (const doc of vscode.workspace.textDocuments) {
        if (doc.isDirty && doc.uri.scheme === 'file' && wanted.has(path.relative(root, doc.uri.fsPath).split(path.sep).join('/'))) await doc.save();
      }
      const status = await git.status(); // the list may have changed since it was drawn
      if (status.changes.some(c => c.kind === 'conflict')) throw new Error('Resolve all conflicts first.');
      const files = status.changes.filter(c => wanted.has(c.path));
      const operation = await git.operation();
      if (!files.length && !request.amend && operation !== 'merge') throw new Error('Select at least one file to commit.');
      await git.commit({ message: request.message, files, amend: request.amend });
      done = true;
      vscode.window.setStatusBarMessage(`$(check) Committed ${plural(files.length, 'file')}`, 4000);
    });
    return done ? { needsForce } : undefined;
  }

  async rollback(files: FileChange[]): Promise<void> {
    const eligible = files.filter(f => f.kind !== 'untracked' && f.kind !== 'conflict');
    if (!eligible.length) return;
    const what = eligible.length === 1 ? `"${eligible[0].path}"` : plural(eligible.length, 'file');
    const kept = eligible.some(f => f.kind === 'added') ? ' Newly added files stay on disk as unversioned files.' : '';
    if (!await confirm(`Roll back ${what}?`, 'Rollback', `Local changes will be lost. This cannot be undone.${kept}`)) return;
    await this.run('Rollback', ({ git }) => git.rollback(eligible));
  }

  async deleteUntracked(file: FileChange): Promise<void> {
    if (!await confirm(`Move "${file.path}" to the trash?`, 'Move to Trash')) return;
    await this.run('Delete', async ({ api }) => {
      await vscode.workspace.fs.delete(vscode.Uri.file(path.join(api.rootUri.fsPath, file.path)), { useTrash: true });
    });
  }

  async markResolved(file: FileChange): Promise<void> {
    const state = this.model.state;
    if (!state) return;
    const uri = vscode.Uri.file(path.join(state.api.rootUri.fsPath, file.path));
    await vscode.workspace.textDocuments.find(d => d.uri.fsPath === uri.fsPath && d.isDirty)?.save();
    const text = await vscode.workspace.fs.readFile(uri).then(b => Buffer.from(b).toString('utf8'), () => '');
    if (/^(<{7}|>{7}) /m.test(text) &&
      !await confirm(`"${file.path}" still contains conflict markers. Mark it as resolved anyway?`, 'Mark as Resolved')) return;
    await this.run('Mark as resolved', ({ git }) => git.add([file.path]));
  }

  async abortOperation(): Promise<void> {
    const operation = this.model.state?.operation;
    if (!operation) return;
    if (!await confirm(`Abort the ${operation}?`, 'Abort', 'Conflict resolutions made so far will be lost.')) return;
    await this.run(`Abort ${operation}`, ({ git }) => git.abort(operation));
  }

  async continueOperation(): Promise<void> {
    const operation = this.model.state?.operation;
    if (!operation) return;
    await this.run(`Continue ${operation}`, async ({ git }) => {
      // Edits made while resolving are part of the step being continued.
      await git.add((await git.status()).changes.filter(c => c.kind !== 'untracked' && c.kind !== 'conflict' && c.y !== '.').map(c => c.path));
      await git.continueOperation(operation);
    });
  }

  // --- Remote ----------------------------------------------------------------

  async fetch(): Promise<void> {
    if (await this.run('Fetch', ({ api }) => api.fetch({ all: true, prune: true }))) {
      vscode.window.setStatusBarMessage('$(check) Fetched', 3000);
    }
  }

  /** Rider's "Update Project": fetch, then merge or rebase onto the upstream branch. */
  async update(method?: 'merge' | 'rebase'): Promise<boolean> {
    const status = this.model.state?.status;
    if (status && !status.upstream) {
      void vscode.window.showWarningMessage(`${status.branch ? `Branch "${status.branch}"` : 'A detached HEAD'} has no upstream branch to update from.`);
      return false;
    }
    method ??= await this.updateMethod();
    if (!method) return false;
    const ok = await this.run('Update project', async ({ api, git }) => {
      await api.fetch({});
      await (method === 'merge' ? git.merge('@{upstream}') : git.rebase('@{upstream}'));
    });
    if (ok) vscode.window.setStatusBarMessage('$(check) Project updated', 4000);
    return ok;
  }

  private async updateMethod(): Promise<'merge' | 'rebase' | undefined> {
    const setting = config().get<string>('updateMethod');
    if (setting === 'merge' || setting === 'rebase') return setting;
    const pick = await vscode.window.showQuickPick([
      { label: 'Merge incoming changes into the current branch', method: 'merge' as const },
      { label: 'Rebase the current branch on top of incoming changes', method: 'rebase' as const },
    ], { title: 'Update Project', placeHolder: 'Set "gitelligent.updateMethod" to skip this question' });
    return pick?.method;
  }

  async push(options: { ask: boolean; force?: boolean; branch?: string }): Promise<void> {
    const { force } = options;
    const state = this.model.state;
    const name = options.branch ?? state?.status.branch;
    if (state && !name) {
      void vscode.window.showWarningMessage('HEAD is detached. Check out a branch before pushing.');
      return;
    }
    let rejected = false;
    const ok = await this.run('Push', async ({ git, api }) => {
      const branch = (await git.branches()).find(b => !b.remote && b.name === name);
      if (!branch) throw new Error(`Branch "${name}" has no commits yet.`);
      const tracked = branch.upstreamRemote && branch.upstreamBranch && branch.upstreamRemote !== '.';
      const remote = tracked ? branch.upstreamRemote! : await this.pickRemote(await git.remotes());
      if (!remote) return;
      const target = tracked ? branch.upstreamBranch! : branch.name;

      if (force) {
        if (!await confirm(`Force push "${branch.name}" to ${remote}/${target}?`, 'Force Push',
          'This replaces the history of the remote branch. Commits others pushed since your last fetch are protected (--force-with-lease).')) return;
      } else if (options.ask && config().get<boolean>('confirmPush') && branch.current) {
        const commits = await git.unpushed(branch.upstreamGone ? undefined : branch.upstream, 11);
        if (tracked && !branch.upstreamGone && !commits.length) {
          void vscode.window.showInformationMessage('Everything is up to date. There is nothing to push.');
          return;
        }
        const list = commits.slice(0, 10).map(c => `${shortSha(c.sha)}  ${c.subject}`).join('\n') + (commits.length > 10 ? '\n…' : '');
        if (!await confirm(`Push "${branch.name}" to ${remote}/${target}?`, 'Push', list || 'No new commits; this creates the remote branch.')) return;
      }
      try {
        await api.push(remote, `${branch.name}:${target}`, !tracked || branch.upstreamGone, force ? 1 : undefined);
        vscode.window.setStatusBarMessage(`$(check) Pushed to ${remote}/${target}`, 4000);
      } catch (e) {
        if (!force && branch.current && tracked && /\[rejected\]|non-fast-forward|fetch first/.test(errorText(e))) rejected = true;
        else throw e;
      }
    });
    if (ok && rejected) {
      const choice = await vscode.window.showWarningMessage('Push rejected: the remote branch has commits you do not have yet.',
        { modal: true, detail: 'Update your branch and push again?' }, 'Merge and Push', 'Rebase and Push');
      if (choice && await this.update(choice === 'Merge and Push' ? 'merge' : 'rebase')) await this.push({ ask: false });
    }
  }

  private async pickRemote(remotes: string[]): Promise<string | undefined> {
    if (!remotes.length) throw new Error('This repository has no remote. Add one with "git remote add origin <url>".');
    return remotes.length === 1 ? remotes[0] : vscode.window.showQuickPick(remotes, { title: 'Push to which remote?' });
  }

  // --- Branches ----------------------------------------------------------------

  async checkout(branch: Branch): Promise<void> {
    if (branch.current) return;
    let blocked = false;
    const ok = await this.run('Checkout', async ({ git }) => {
      try {
        await git.switchTo(branch, await git.branches());
      } catch (e) {
        if (e instanceof GitError && /would be overwritten/.test(e.stderr)) blocked = true;
        else throw e;
      }
    });
    if (!ok || !blocked) return;
    if (!await confirm(`Your local changes would be overwritten by checking out "${branch.name}".`, 'Smart Checkout',
      'Smart Checkout stashes your changes, checks out the branch, and applies them again.')) return;
    await this.run('Smart checkout', async ({ git }) => {
      const clean = await git.withStash(`Smart checkout of ${branch.name}`, async () => git.switchTo(branch, await git.branches()));
      if (!clean) void vscode.window.showWarningMessage('Your changes conflict with this branch. Resolve the conflicts; the stash was kept as a backup.');
    });
  }

  async newBranch(from?: string): Promise<void> {
    const git = this.model.state?.git;
    const start = from ?? 'HEAD';
    const name = await vscode.window.showInputBox({
      title: `New branch from ${from ?? this.model.state?.status.branch ?? 'HEAD'}`,
      prompt: 'Branch name. It will be checked out.',
      validateInput: async v => (!v || await git?.isValidBranchName(v) ? undefined : 'Not a valid branch name'),
    });
    if (name) await this.run('New branch', g => g.git.createBranch(name, start, true));
  }

  async renameBranch(branch: Branch): Promise<void> {
    const git = this.model.state?.git;
    const name = await vscode.window.showInputBox({
      title: `Rename ${branch.name}`, value: branch.name,
      validateInput: async v => (!v || await git?.isValidBranchName(v) ? undefined : 'Not a valid branch name'),
    });
    if (name && name !== branch.name) await this.run('Rename branch', g => g.git.renameBranch(branch.name, name));
  }

  async deleteBranch(branch: Branch): Promise<void> {
    if (!await confirm(`Delete local branch "${branch.name}"?`, 'Delete')) return;
    let unmerged = false;
    await this.run('Delete branch', async ({ git }) => {
      try {
        await git.deleteBranch(branch.name, false);
      } catch (e) {
        if (e instanceof GitError && /not fully merged/.test(e.stderr)) unmerged = true;
        else throw e;
      }
    });
    if (unmerged && await confirm(`"${branch.name}" has commits that are not merged. Delete it anyway?`, 'Delete Anyway',
      `Its last commit is ${shortSha(branch.sha)}; you can restore the branch from that hash for a while.`)) {
      await this.run('Delete branch', ({ git }) => git.deleteBranch(branch.name, true));
    }
  }

  async mergeBranch(branch: Branch): Promise<void> {
    if (await confirm(`Merge "${branch.name}" into "${this.model.state?.status.branch ?? 'HEAD'}"?`, 'Merge')) {
      await this.run('Merge', ({ git }) => git.merge(branch.name));
    }
  }

  async rebaseOnto(branch: Branch): Promise<void> {
    if (await confirm(`Rebase "${this.model.state?.status.branch ?? 'HEAD'}" onto "${branch.name}"?`, 'Rebase',
      'This rewrites the commits of the current branch that are not in the other one.')) {
      await this.run('Rebase', ({ git }) => git.rebase(branch.name));
    }
  }

  // --- Commits -------------------------------------------------------------------

  async cherryPick(commit: Commit): Promise<void> {
    await this.run('Cherry-pick', ({ git }) => git.cherryPick(commit.sha));
  }

  async revertCommit(commit: Commit): Promise<void> {
    if (await confirm(`Revert "${commit.subject}"?`, 'Revert', 'This creates a new commit that undoes it.')) {
      await this.run('Revert', ({ git }) => git.revert(commit.sha));
    }
  }

  async resetTo(commit: Commit): Promise<void> {
    const pick = await vscode.window.showQuickPick([
      { label: 'Soft', description: 'Keep all changes, staged', mode: 'soft' as const },
      { label: 'Mixed', description: 'Keep all changes, unstaged', mode: 'mixed' as const },
      { label: 'Hard', description: 'Discard all changes', mode: 'hard' as const },
    ], { title: `Reset ${this.model.state?.status.branch ?? 'HEAD'} to ${shortSha(commit.sha)}` });
    if (!pick) return;
    if (pick.mode === 'hard' && !await confirm(`Hard reset to ${shortSha(commit.sha)}?`, 'Reset',
      'All uncommitted changes to tracked files will be lost. This cannot be undone.')) return;
    await this.run('Reset', ({ git }) => git.reset(commit.sha, pick.mode));
  }

  // --- Stashes -------------------------------------------------------------------

  async stash(): Promise<void> {
    if (!this.model.state?.status.changes.length) {
      void vscode.window.showInformationMessage('There are no local changes to stash.');
      return;
    }
    const message = await vscode.window.showInputBox({ title: 'Stash Changes', prompt: 'Message (optional)' });
    if (message === undefined) return;
    let untracked = false;
    if (this.model.state.status.changes.some(c => c.kind === 'untracked')) {
      const pick = await vscode.window.showQuickPick(['Leave unversioned files alone', 'Stash unversioned files too'], { title: 'Stash Changes' });
      if (!pick) return;
      untracked = pick.startsWith('Stash');
    }
    await this.run('Stash', ({ git }) => git.stashPush(message, untracked));
  }

  async stashAction(action: 'apply' | 'pop' | 'drop', stash: Stash): Promise<void> {
    if (action === 'drop' && !await confirm(`Drop "${stash.message}"?`, 'Drop', 'The stashed changes will be lost.')) return;
    await this.run(`Stash ${action}`, ({ git }) => git.stashRun(action, stash));
  }
}
