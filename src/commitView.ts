import { randomBytes } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Actions } from './actions';
import { Model } from './model';
import { FileChange } from './parsers';
import { diffWithHead } from './revisions';

type Message =
  | { type: 'ready' | 'lastMessage' | 'abort' | 'continue' | 'init' }
  | { type: 'commit'; paths: string[]; message: string; amend: boolean; push: boolean }
  | { type: 'rollback'; paths: string[] }
  | { type: 'diff' | 'open' | 'delete' | 'resolve'; path: string };

/** The commit panel: a web view, because tree views cannot hold a message box and buttons. */
export class CommitView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;

  constructor(private readonly extensionUri: vscode.Uri, private readonly model: Model, private readonly actions: Actions) {
    model.onStatus(() => this.update());
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.onDidReceiveMessage((m: Message) => this.receive(m));
    view.onDidDispose(() => { this.view = undefined; });
    view.webview.html = this.html(view.webview, media);
  }

  private update(): void {
    if (!this.view) return;
    const state = this.model.state;
    const status = state?.status;
    const count = status?.changes.length ?? 0;
    this.view.badge = count ? { value: count, tooltip: `${count} changed file${count === 1 ? '' : 's'}` } : undefined;
    this.view.description = status
      ? [status.branch ?? `detached at ${status.head?.slice(0, 8)}`, status.ahead ? `↑${status.ahead}` : '', status.behind ? `↓${status.behind}` : ''].filter(Boolean).join(' ')
      : '';
    void this.view.webview.postMessage({
      type: 'state',
      root: state?.git.root,
      hasHead: !!status?.head,
      operation: state?.operation,
      changes: status?.changes.map(({ path, origPath, kind }) => ({ path, origPath, kind })) ?? [],
    });
  }

  private find(paths: string[]): FileChange[] {
    const wanted = new Set(paths);
    return this.model.state?.status.changes.filter(c => wanted.has(c.path)) ?? [];
  }

  private async receive(message: Message): Promise<void> {
    const state = this.model.state;
    switch (message.type) {
      case 'ready': this.update(); break;
      case 'init': await vscode.commands.executeCommand('git.init'); break;
      case 'abort': await this.actions.abortOperation(); break;
      case 'continue': await this.actions.continueOperation(); break;
      case 'rollback': await this.actions.rollback(this.find(message.paths)); break;
      case 'lastMessage': {
        const text = await state?.git.lastCommitMessage().catch(() => '') ?? '';
        void this.view?.webview.postMessage({ type: 'lastMessage', text });
        break;
      }
      case 'commit': {
        void this.view?.webview.postMessage({ type: 'busy', busy: true });
        const { paths, message: text, amend, push } = message;
        const result = await this.actions.commit({ paths, message: text, amend });
        if (result) void this.view?.webview.postMessage({ type: 'committed' });
        void this.view?.webview.postMessage({ type: 'busy', busy: false });
        if (result && push) await this.actions.push({ ask: false, force: result.needsForce });
        break;
      }
      default: {
        const [file] = this.find([message.path]);
        if (!file || !state) return;
        if (message.type === 'diff') await diffWithHead(state.git.root, state.status.head, file);
        if (message.type === 'open') await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(state.git.root, file.path)));
        if (message.type === 'delete') await this.actions.deleteUntracked(file);
        if (message.type === 'resolve') await this.actions.markResolved(file);
      }
    }
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = randomBytes(16).toString('hex');
    const uri = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name));
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${uri('commit.css')}">
  <title>Commit</title>
</head>
<body>
  <div id="empty" hidden>
    <p>No Git repository is open.</p>
    <button id="init" class="primary">Initialize Repository</button>
  </div>
  <main id="main" hidden>
    <div id="operation" hidden>
      <span id="operation-text"></span>
      <button id="continue" class="secondary">Continue</button>
      <button id="abort" class="secondary">Abort</button>
    </div>
    <div id="files"></div>
    <form id="form">
      <label class="check"><input type="checkbox" id="amend"> Amend last commit</label>
      <textarea id="message" rows="4" placeholder="Commit message" aria-label="Commit message"></textarea>
      <div class="buttons">
        <button type="submit" id="commit" class="primary" title="Ctrl+Enter or Cmd+Enter">Commit</button>
        <button type="button" id="commit-push" class="secondary">Commit and Push</button>
      </div>
    </form>
  </main>
  <script nonce="${nonce}" src="${uri('commit.js')}"></script>
</body>
</html>`;
  }
}
