import * as path from 'node:path';
import * as vscode from 'vscode';
import { Model } from './model';
import { Branch, ChangedFile, Commit, Stash } from './parsers';
import { revisionUri, shortSha } from './revisions';

export function ago(seconds: number): string {
  const diff = Math.max(0, Date.now() / 1000 - seconds);
  const units: [number, string][] = [[31536000, 'year'], [2592000, 'month'], [604800, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute']];
  for (const [size, name] of units) {
    const n = Math.floor(diff / size);
    if (n >= 1) return `${n} ${name}${n === 1 ? '' : 's'} ago`;
  }
  return 'just now';
}

abstract class Tree<T> implements vscode.TreeDataProvider<T> {
  protected readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  constructor(protected readonly model: Model) {
    model.onRefs(() => this.emitter.fire());
  }
  abstract getTreeItem(element: T): vscode.TreeItem;
  abstract getChildren(element?: T): Promise<T[]>;
}

// --- Branches ------------------------------------------------------------------

export interface BranchGroup { group: string; branches: Branch[]; remote: boolean }
export type BranchNode = BranchGroup | Branch;

export class BranchTree extends Tree<BranchNode> {
  async getChildren(node?: BranchNode): Promise<BranchNode[]> {
    if (node) return 'group' in node ? node.branches : [];
    const all = await this.model.state?.git.branches() ?? [];
    if (!all.length) return [];
    const remotes = [...new Set(all.flatMap(b => b.remote ?? []))].sort();
    return [
      { group: 'Local', branches: all.filter(b => !b.remote), remote: false },
      ...remotes.map(r => ({ group: r, branches: all.filter(b => b.remote === r), remote: true })),
    ];
  }

  getTreeItem(node: BranchNode): vscode.TreeItem {
    if ('group' in node) {
      const item = new vscode.TreeItem(node.group,
        node.remote ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
      item.iconPath = new vscode.ThemeIcon(node.remote ? 'cloud' : 'device-desktop');
      item.id = `group:${node.remote}:${node.group}`;
      return item;
    }
    const item = new vscode.TreeItem(node.remote ? node.name.slice(node.remote.length + 1) : node.name);
    item.id = `${node.remote ? 'remote' : 'local'}:${node.name}`;
    item.iconPath = node.current
      ? new vscode.ThemeIcon('tag', new vscode.ThemeColor('charts.yellow'))
      : new vscode.ThemeIcon('git-branch');
    const counts = [node.ahead ? `↑${node.ahead}` : '', node.behind ? `↓${node.behind}` : ''].filter(Boolean).join(' ');
    item.description = [node.current ? 'current' : '', counts, node.upstreamGone ? 'upstream deleted' : ''].filter(Boolean).join('  ');
    item.tooltip = node.upstream ? `${node.name} → ${node.upstream}` : node.name;
    item.contextValue = node.remote ? 'branch.remote' : node.current ? 'branch.current' : 'branch.local';
    return item;
  }
}

// --- Log -------------------------------------------------------------------------

export interface CommitFileNode { commit: Commit; file: ChangedFile; root: string }
export interface MoreNode { more: true }
export type LogNode = { commit: Commit; file?: undefined } | CommitFileNode | MoreNode;

const PAGE = 100;

export class LogTree extends Tree<LogNode> {
  private limit = PAGE;
  filter: { ref?: string; path?: string; text?: string } = {};
  view?: vscode.TreeView<LogNode>;

  setFilter(change: LogTree['filter']): void {
    this.filter = { ...this.filter, ...change };
    this.limit = PAGE;
    this.showFilter();
    this.emitter.fire();
  }

  clearFilter(): void {
    this.setFilter({ ref: undefined, path: undefined, text: undefined });
  }

  more(): void {
    this.limit += PAGE;
    this.emitter.fire();
  }

  private showFilter(): void {
    const { ref, path: file, text } = this.filter;
    const parts = [ref, file && path.basename(file), text && `"${text}"`].filter(Boolean);
    if (this.view) this.view.description = parts.join(' · ');
    void vscode.commands.executeCommand('setContext', 'gitelligent.logFiltered', parts.length > 0);
  }

  async getChildren(node?: LogNode): Promise<LogNode[]> {
    const state = this.model.state;
    if (!state?.status.head) return [];
    if (!node) {
      const commits = await state.git.logCommits({ ...this.filter, limit: this.limit + 1 }).catch(async e => {
        if (!this.filter.ref) throw e;
        this.setFilter({ ref: undefined }); // the branch was deleted
        return [];
      });
      const nodes: LogNode[] = commits.slice(0, this.limit).map(commit => ({ commit }));
      if (commits.length > this.limit) nodes.push({ more: true });
      return nodes;
    }
    if ('more' in node || node.file) return [];
    return (await state.git.commitFiles(node.commit)).map(file => ({ commit: node.commit, file, root: state.git.root }));
  }

  getTreeItem(node: LogNode): vscode.TreeItem {
    if ('more' in node) {
      const item = new vscode.TreeItem('Load more…');
      item.command = { command: 'gitelligent.log.more', title: 'Load More' };
      return item;
    }
    const { commit, file } = node;
    if (file) {
      const item = new vscode.TreeItem(path.basename(file.path));
      const dir = path.dirname(file.path);
      item.description = [file.status, dir === '.' ? '' : dir].filter(Boolean).join('  ');
      item.resourceUri = revisionUri(node.root, commit.sha, file.path); // file type icon
      item.iconPath = vscode.ThemeIcon.File;
      item.tooltip = file.origPath ? `${file.origPath} → ${file.path}` : file.path;
      item.contextValue = 'commitFile';
      item.command = { command: 'gitelligent.log.diffFile', title: 'Show Diff', arguments: [node] };
      return item;
    }
    const item = new vscode.TreeItem(commit.subject || '(no message)', vscode.TreeItemCollapsibleState.Collapsed);
    item.id = commit.sha;
    const refs = commit.refs.map(r => r.replace('HEAD -> ', '')).filter(r => r !== 'HEAD' && !r.endsWith('/HEAD'));
    item.description = [refs.length ? `[${refs.join(', ')}]` : '', commit.author, ago(commit.time)].filter(Boolean).join('  ');
    item.iconPath = new vscode.ThemeIcon(commit.parents.length > 1 ? 'git-merge' : 'git-commit');
    item.contextValue = 'commit';
    return item;
  }

  async resolveTreeItem(item: vscode.TreeItem, node: LogNode): Promise<vscode.TreeItem> {
    if ('more' in node || node.file || !this.model.state) return item;
    const { message } = await this.model.state.git.commitInfo(node.commit.sha);
    const tooltip = new vscode.MarkdownString();
    tooltip.appendText(`${message}\n\n${node.commit.author} <${node.commit.email}>\n${new Date(node.commit.time * 1000).toLocaleString()}\n${shortSha(node.commit.sha)}`);
    item.tooltip = tooltip;
    return item;
  }
}

// --- Stashes -------------------------------------------------------------------------

export class StashTree extends Tree<Stash> {
  async getChildren(node?: Stash): Promise<Stash[]> {
    return node ? [] : await this.model.state?.git.stashes() ?? [];
  }

  getTreeItem(stash: Stash): vscode.TreeItem {
    const item = new vscode.TreeItem(stash.message);
    item.description = ago(stash.time);
    item.iconPath = new vscode.ThemeIcon('archive');
    item.contextValue = 'stash';
    item.command = { command: 'gitelligent.stash.show', title: 'Show Stash', arguments: [stash] };
    return item;
  }
}
