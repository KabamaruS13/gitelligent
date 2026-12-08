import * as path from 'node:path';
import * as vscode from 'vscode';
import { Actions } from './actions';
import { Annotator } from './annotate';
import { CommitView } from './commitView';
import { GitApi, Model } from './model';
import { Branch, Commit, Stash } from './parsers';
import { RevisionProvider, SCHEME, diffInCommit, parseRevision, showCommit } from './revisions';
import { BranchTree, CommitFileNode, LogTree, StashTree } from './trees';

export async function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('Gitelligent');
  context.subscriptions.push(output);

  const builtIn = vscode.extensions.getExtension<{ enabled: boolean; getAPI(version: 1): GitApi }>('vscode.git');
  let api: GitApi | undefined;
  try {
    api = (await builtIn?.activate())?.getAPI(1);
  } catch (e) {
    output.appendLine(String(e)); // thrown when "git.enabled" is off
  }
  if (!api) {
    void vscode.window.showErrorMessage('Gitelligent needs the built-in Git extension. Check that "git.enabled" is on and Git is installed.');
    return undefined;
  }

  const git = api;
  const model = new Model(git, output);
  const actions = new Actions(model);
  const annotator = new Annotator(model);
  const log = new LogTree(model);
  log.view = vscode.window.createTreeView('gitelligent.log', { treeDataProvider: log, showCollapseAll: true });

  context.subscriptions.push(
    model, annotator, log.view,
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, new RevisionProvider(root => model.gitFor(root))),
    vscode.window.registerWebviewViewProvider('gitelligent.commit', new CommitView(context.extensionUri, model, actions)),
    vscode.window.registerTreeDataProvider('gitelligent.branches', new BranchTree(model)),
    vscode.window.registerTreeDataProvider('gitelligent.stashes', new StashTree(model)),
  );

  const command = (name: string, run: (...args: any[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(`gitelligent.${name}`, run));

  command('refresh', () => model.refresh(true));
  command('fetch', () => actions.fetch());
  command('update', () => actions.update());
  command('push', () => actions.push({ ask: true }));
  command('forcePush', () => actions.push({ ask: true, force: true }));
  command('showOutput', () => output.show());
  command('switchRepository', async () => {
    const pick = await vscode.window.showQuickPick(git.repositories.map(repository => ({
      label: path.basename(repository.rootUri.fsPath), description: repository.rootUri.fsPath, repository,
    })), { title: 'Switch Repository' });
    if (pick) model.select(pick.repository);
  });

  // Branches
  command('branch.new', () => actions.newBranch());
  command('branch.newFrom', (b: Branch) => actions.newBranch(b.name));
  command('branch.checkout', (b: Branch) => actions.checkout(b));
  command('branch.merge', (b: Branch) => actions.mergeBranch(b));
  command('branch.rebase', (b: Branch) => actions.rebaseOnto(b));
  command('branch.push', (b: Branch) => actions.push({ ask: true, branch: b.name }));
  command('branch.rename', (b: Branch) => actions.renameBranch(b));
  command('branch.delete', (b: Branch) => actions.deleteBranch(b));
  command('branch.log', async (b: Branch) => {
    log.setFilter({ ref: b.name, path: undefined });
    await vscode.commands.executeCommand('gitelligent.log.focus');
  });

  // Log
  command('log.more', () => log.more());
  command('log.clearFilter', () => log.clearFilter());
  command('log.search', async () => {
    const text = await vscode.window.showInputBox({ title: 'Search Commit Messages', value: log.filter.text });
    if (text !== undefined) log.setFilter({ text: text || undefined });
  });
  command('log.diffFile', (n: CommitFileNode) => diffInCommit(n.root, n.commit, n.file));
  command('log.showCommit', (n: { commit: Commit }) => model.state && showCommit(model.state.git, n.commit.sha));
  command('log.copyHash', (n: { commit: Commit }) => vscode.env.clipboard.writeText(n.commit.sha));
  command('log.newBranch', (n: { commit: Commit }) => actions.newBranch(n.commit.sha));
  command('log.cherryPick', (n: { commit: Commit }) => actions.cherryPick(n.commit));
  command('log.revert', (n: { commit: Commit }) => actions.revertCommit(n.commit));
  command('log.reset', (n: { commit: Commit }) => actions.resetTo(n.commit));
  command('fileHistory', async (resource?: vscode.Uri) => {
    const uri = resource instanceof vscode.Uri ? resource : vscode.window.activeTextEditor?.document.uri;
    const repository = uri?.scheme === 'file' ? git.getRepository(uri) : null;
    if (!uri || !repository) {
      void vscode.window.showWarningMessage('This file is not in a Git repository.');
      return;
    }
    if (model.state?.api !== repository) model.select(repository);
    const file = path.relative(repository.rootUri.fsPath, uri.fsPath).split(path.sep).join('/');
    log.setFilter({ path: file, ref: undefined, text: undefined });
    await vscode.commands.executeCommand('gitelligent.log.focus');
  });

  // Stashes
  command('stash.push', () => actions.stash());
  command('stash.show', (s: Stash) => model.state && showCommit(model.state.git, s.sha));
  command('stash.apply', (s: Stash) => actions.stashAction('apply', s));
  command('stash.pop', (s: Stash) => actions.stashAction('pop', s));
  command('stash.drop', (s: Stash) => actions.stashAction('drop', s));

  // Annotate. The gutter menu passes a resource, but the click has already made that editor active.
  const toggle = async () => {
    const editor = vscode.window.activeTextEditor;
    if (editor) await annotator.toggle(editor);
  };
  command('annotate', toggle);
  command('closeAnnotations', toggle);
  command('showCommit', (root: string, sha: string) => showCommit(model.gitFor(root), sha));
  command('copyHash', (sha: string) => vscode.env.clipboard.writeText(sha));
  command('annotatePrevious', (root: string, sha: string, file: string, line: number) => annotator.annotatePrevious(root, sha, file, line));
  command('showLineCommit', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    if (!annotator.isAnnotated(editor.document)) await annotator.show(editor.document);
    const info = annotator.lineInfo(editor.document, editor.selection.active.line);
    if (info && !/^0+$/.test(info.line.commit.sha)) await showCommit(info.git, info.line.commit.sha);
  });

  return { model, actions, annotator, log, parseRevision }; // used by the integration tests
}
