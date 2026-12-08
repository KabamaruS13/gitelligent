import * as path from 'node:path';
import * as vscode from 'vscode';
import { Git } from './git';
import { ChangedFile, Commit, FileChange } from './parsers';

export const SCHEME = 'gitelligent';

export interface Revision {
  root: string;
  /** Full commit hash, or empty for "the file does not exist here". */
  ref: string;
  path: string;
}

export function revisionUri(root: string, ref: string, file: string): vscode.Uri {
  const revision: Revision = { root, ref, path: file };
  return vscode.Uri.from({ scheme: SCHEME, path: '/' + file, query: JSON.stringify(revision) });
}

export function parseRevision(uri: vscode.Uri): Revision | undefined {
  return uri.scheme === SCHEME ? JSON.parse(uri.query) as Revision : undefined;
}

/** Serves files as they were in a commit. The content of a hash never changes, so no change events are needed. */
export class RevisionProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly gitFor: (root: string) => Git) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const revision = parseRevision(uri);
    return revision?.ref ? this.gitFor(revision.root).show(revision.ref, revision.path) : '';
  }
}

export const shortSha = (sha: string) => sha.slice(0, 8);

export async function diffWithHead(root: string, head: string | undefined, change: FileChange): Promise<void> {
  const file = vscode.Uri.file(path.join(root, change.path));
  if (change.kind === 'untracked' || change.kind === 'conflict') {
    await vscode.commands.executeCommand('vscode.open', file);
    return;
  }
  const left = revisionUri(root, change.kind === 'added' ? '' : head ?? '', change.origPath ?? change.path);
  const right = change.kind === 'deleted' ? revisionUri(root, '', change.path) : file;
  await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(change.path)} (HEAD ↔ Local)`);
}

function sides(root: string, commit: Pick<Commit, 'sha' | 'parents'>, file: ChangedFile): [vscode.Uri, vscode.Uri] {
  return [
    revisionUri(root, file.status === 'A' ? '' : commit.parents[0] ?? '', file.origPath ?? file.path),
    revisionUri(root, file.status === 'D' ? '' : commit.sha, file.path),
  ];
}

export async function diffInCommit(root: string, commit: Pick<Commit, 'sha' | 'parents'>, file: ChangedFile): Promise<void> {
  const [left, right] = sides(root, commit, file);
  await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(file.path)} (${shortSha(commit.sha)})`);
}

/** Opens every file of a commit in one multi-file diff editor. */
export async function showCommit(git: Git, sha: string): Promise<void> {
  const { commit } = await git.commitInfo(sha);
  const files = await git.commitFiles(commit);
  if (!files.length) {
    void vscode.window.showInformationMessage(`Commit ${shortSha(sha)} changes no files.`);
    return;
  }
  await vscode.commands.executeCommand('vscode.changes', `${shortSha(sha)} ${commit.subject}`,
    files.map(f => [vscode.Uri.file(path.join(git.root, f.path)), ...sides(git.root, commit, f)]));
}
