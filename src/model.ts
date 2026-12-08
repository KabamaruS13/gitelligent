import * as vscode from 'vscode';
import { Git, Operation } from './git';
import { Status } from './parsers';

/** The parts of the built-in Git extension's API (version 1) used here. */
export interface GitApiRepository {
  readonly rootUri: vscode.Uri;
  readonly state: { readonly onDidChange: vscode.Event<void> };
  fetch(options: { all?: boolean; prune?: boolean }): Promise<void>;
  push(remote: string, branch: string, setUpstream?: boolean, force?: 0 | 1): Promise<void>;
}
export interface GitApi {
  readonly git: { readonly path: string };
  readonly repositories: GitApiRepository[];
  readonly onDidOpenRepository: vscode.Event<GitApiRepository>;
  readonly onDidCloseRepository: vscode.Event<GitApiRepository>;
  getRepository(uri: vscode.Uri): GitApiRepository | null;
}

export interface RepoState {
  git: Git;
  api: GitApiRepository;
  status: Status;
  operation?: Operation;
}

/**
 * The repository shown in the side bar. The built-in Git extension finds repositories and
 * watches them for changes; everything displayed is read with our own git calls.
 */
export class Model implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private watcher?: vscode.Disposable;
  private selected?: GitApiRepository;
  private fingerprint = '';
  private running?: Promise<void>;
  private again = false;
  private timer?: NodeJS.Timeout;

  private readonly statusEmitter = new vscode.EventEmitter<void>();
  private readonly refsEmitter = new vscode.EventEmitter<void>();
  /** Files, branch or operation in progress changed. */
  readonly onStatus = this.statusEmitter.event;
  /** Commits, branches or stashes changed. */
  readonly onRefs = this.refsEmitter.event;

  state?: RepoState;

  constructor(readonly api: GitApi, readonly output: vscode.OutputChannel) {
    this.disposables.push(
      this.statusEmitter, this.refsEmitter,
      api.onDidOpenRepository(() => this.repositoriesChanged()),
      api.onDidCloseRepository(() => this.repositoriesChanged()),
      vscode.workspace.onDidSaveTextDocument(() => this.schedule()),
    );
    this.repositoriesChanged();
  }

  gitFor(root: string): Git {
    return new Git(root, this.api.git.path, line => this.output.appendLine(line));
  }

  select(repository: GitApiRepository | undefined): void {
    this.selected = repository;
    this.watcher?.dispose();
    this.watcher = repository?.state.onDidChange(() => this.schedule());
    this.state = undefined;
    this.fingerprint = '';
    void this.refresh(true);
  }

  private repositoriesChanged(): void {
    const all = this.api.repositories;
    void vscode.commands.executeCommand('setContext', 'gitelligent.multipleRepos', all.length > 1);
    if (!this.selected || !all.includes(this.selected)) this.select(all[0]);
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), 150);
  }

  /** Re-reads the repository. Calls made while one is running are combined into a single follow-up. */
  async refresh(force = false): Promise<void> {
    if (force) this.fingerprint = '';
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.load();
      } while (this.again);
    })().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async load(): Promise<void> {
    const api = this.selected;
    if (!api) {
      this.state = undefined;
      this.statusEmitter.fire();
      this.refsEmitter.fire();
      return;
    }
    try {
      const git = this.state?.git ?? this.gitFor(api.rootUri.fsPath);
      const [status, operation, refs] = await Promise.all([git.status(), git.operation(), git.refsFingerprint()]);
      if (api !== this.selected) return;
      this.state = { git, api, status, operation };
      this.statusEmitter.fire();
      const fingerprint = `${status.branch}\n${status.upstream}\n${refs}`;
      if (fingerprint !== this.fingerprint) {
        this.fingerprint = fingerprint;
        this.refsEmitter.fire();
      }
    } catch (e) {
      this.output.appendLine(`Refresh failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.watcher?.dispose();
    this.disposables.forEach(d => d.dispose());
  }
}
