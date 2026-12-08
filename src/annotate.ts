import * as path from 'node:path';
import * as vscode from 'vscode';
import { Git } from './git';
import { Model } from './model';
import { Blame, BlameLine, isUncommitted } from './parsers';
import { parseRevision, revisionUri, shortSha } from './revisions';
import { ago } from './trees';

const NBSP = ' ';
const DATE_WIDTH = 10;

interface Annotation {
  git: Git;
  blame: Blame;
  /** Document version the blame belongs to. */
  version: number;
}

const config = () => vscode.workspace.getConfiguration('gitelligent.annotate');

function isoDate(seconds: number): string {
  const d = new Date(seconds * 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function fit(text: string, width: number): string {
  const chars = [...text];
  const cut = chars.length > width ? [...chars.slice(0, width - 1), '…'] : chars;
  return cut.join('').padEnd(width + (cut.join('').length - cut.length)).replace(/ /g, NBSP);
}

/** A stable colour per author. */
function hue(text: string): number {
  let hash = 0;
  for (const ch of text) hash = (hash * 31 + ch.codePointAt(0)!) | 0;
  return Math.abs(hash) % 360;
}

/** Rider's "Annotate with Git Blame": a column with date and author in front of every line. */
export class Annotator implements vscode.HoverProvider, vscode.Disposable {
  private readonly type = vscode.window.createTextEditorDecorationType({ rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed });
  private readonly annotations = new Map<string, Annotation>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly model: Model) {
    this.disposables = [
      this.type,
      vscode.languages.registerHoverProvider([{ scheme: 'file' }, { scheme: 'gitelligent' }], this),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateContext()),
      vscode.window.onDidChangeVisibleTextEditors(editors => editors.forEach(e => this.render(e))),
      vscode.workspace.onDidChangeTextDocument(e => { if (e.contentChanges.length) this.schedule(e.document, 400); }),
      vscode.workspace.onDidCloseTextDocument(d => this.forget(d.uri.toString())),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('gitelligent.annotate')) this.refreshAll();
      }),
      model.onRefs(() => this.refreshAll()),
    ];
  }

  isAnnotated(document: vscode.TextDocument): boolean {
    return this.annotations.has(document.uri.toString());
  }

  async toggle(editor: vscode.TextEditor): Promise<void> {
    if (this.isAnnotated(editor.document)) this.hide(editor.document);
    else await this.show(editor.document);
  }

  async show(document: vscode.TextDocument): Promise<void> {
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Annotating…' }, () => this.load(document));
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      void vscode.window.showWarningMessage(/no such path|no such ref|bad revision|ambiguous argument 'HEAD'/i.test(text)
        ? 'This file has not been committed yet, so there is nothing to annotate.'
        : `Cannot annotate this file: ${text.split('\n')[0]}`);
    }
  }

  hide(document: vscode.TextDocument): void {
    this.forget(document.uri.toString());
    for (const editor of this.editorsOf(document)) editor.setDecorations(this.type, []);
    this.updateContext();
  }

  /** What is known about a line, for hovers and commands. */
  lineInfo(document: vscode.TextDocument, line: number): { git: Git; line: BlameLine } | undefined {
    const annotation = this.annotations.get(document.uri.toString());
    const info = annotation?.version === document.version ? annotation.blame.lines[line] : undefined;
    return annotation && info ? { git: annotation.git, line: info } : undefined;
  }

  /** Opens the file as it was before the commit that last changed this line, annotated as well. */
  async annotatePrevious(root: string, sha: string, file: string, line: number): Promise<void> {
    const document = await vscode.workspace.openTextDocument(revisionUri(root, sha, file));
    const at = new vscode.Position(Math.min(Math.max(line, 0), document.lineCount - 1), 0);
    await vscode.window.showTextDocument(document, { preview: false, selection: new vscode.Range(at, at) });
    await this.show(document);
  }

  async provideHover(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.Hover | undefined> {
    if (position.character !== 0) return undefined; // the column sits in front of the first character
    const info = this.lineInfo(document, position.line);
    if (!info) return undefined;
    const { git, line } = info;
    const range = new vscode.Range(position, position);
    if (isUncommitted(line.commit.sha)) return new vscode.Hover('Not committed yet', range);

    const { message } = await git.commitInfo(line.commit.sha);
    const link = (title: string, command: string, ...args: unknown[]) =>
      `[${title}](command:gitelligent.${command}?${encodeURIComponent(JSON.stringify(args))})`;
    const text = new vscode.MarkdownString(undefined, true);
    text.isTrusted = { enabledCommands: ['showCommit', 'copyHash', 'annotatePrevious'].map(c => `gitelligent.${c}`) };
    text.appendText(`${line.commit.author}, ${ago(line.commit.time)} (${new Date(line.commit.time * 1000).toLocaleString()})`);
    text.appendMarkdown('\n\n');
    text.appendText(message);
    text.appendMarkdown('\n\n---\n\n');
    const links = [
      link(`$(git-commit) Show Commit ${shortSha(line.commit.sha)}`, 'showCommit', git.root, line.commit.sha),
      link('$(copy) Copy Hash', 'copyHash', line.commit.sha),
    ];
    if (line.previous) {
      links.push(link('$(history) Annotate Previous Revision', 'annotatePrevious', git.root, line.previous.sha, line.previous.path, line.origLine - 1));
    }
    text.appendMarkdown(links.join(' &nbsp; '));
    return new vscode.Hover(text, range);
  }

  private editorsOf(document: vscode.TextDocument): vscode.TextEditor[] {
    return vscode.window.visibleTextEditors.filter(e => e.document === document);
  }

  private async load(document: vscode.TextDocument): Promise<void> {
    const version = document.version;
    const ignoreWhitespace = config().get<boolean>('ignoreWhitespace');
    const revision = parseRevision(document.uri);
    let git: Git;
    let blame: Blame;
    if (revision) {
      if (!revision.ref) throw new Error('the file does not exist in this revision');
      git = this.model.gitFor(revision.root);
      blame = await git.blame(revision.path, { ref: revision.ref, ignoreWhitespace });
    } else {
      const repository = document.uri.scheme === 'file' ? this.model.api.getRepository(document.uri) : null;
      if (!repository) throw new Error('it is not in a Git repository');
      git = this.model.gitFor(repository.rootUri.fsPath);
      const file = document.uri.fsPath;
      blame = await git.blame(path.basename(file), {
        cwd: path.dirname(file), ignoreWhitespace,
        contents: document.isDirty ? await this.unsavedText(document) : undefined,
      });
    }
    if (document.isClosed) return;
    if (document.version !== version) {
      this.schedule(document, 400, true); // typed on while git was running
      if (this.isAnnotated(document)) return;
    }
    this.annotations.set(document.uri.toString(), { git, blame, version });
    this.editorsOf(document).forEach(e => this.render(e));
    this.updateContext();
  }

  /** VS Code hides a byte order mark; without it git would see the first line as changed. */
  private async unsavedText(document: vscode.TextDocument): Promise<string> {
    const bytes = await vscode.workspace.fs.readFile(document.uri).then(b => b, () => new Uint8Array());
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    return (bom ? '﻿' : '') + document.getText();
  }

  private schedule(document: vscode.TextDocument, delay: number, force = false): void {
    const key = document.uri.toString();
    if (!force && !this.annotations.has(key)) return;
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => {
      this.timers.delete(key);
      this.load(document).catch(() => this.hide(document));
    }, delay));
  }

  private refreshAll(): void {
    for (const document of vscode.workspace.textDocuments) this.schedule(document, 50);
  }

  private render(editor: vscode.TextEditor): void {
    const annotation = this.annotations.get(editor.document.uri.toString());
    if (!annotation || annotation.version !== editor.document.version) return;
    const { lines } = annotation.blame;
    const times = lines.filter(l => !isUncommitted(l.commit.sha)).map(l => l.commit.time);
    const oldest = times.reduce((a, b) => Math.min(a, b), Infinity);
    const newest = times.reduce((a, b) => Math.max(a, b), -Infinity);
    const colors = config().get<string>('colors');
    const nameWidth = Math.min(config().get<number>('authorWidth') ?? 16,
      lines.reduce((w, l) => Math.max(w, isUncommitted(l.commit.sha) ? 0 : [...l.commit.author].length), 4));
    const width = DATE_WIDTH + 1 + nameWidth + 2;

    const background = ({ commit }: BlameLine): string | undefined => {
      if (isUncommitted(commit.sha) || colors === 'none') return undefined;
      if (colors === 'author') return `hsla(${hue(commit.email || commit.author)}, 60%, 50%, 0.22)`;
      const age = newest > oldest ? (commit.time - oldest) / (newest - oldest) : 1;
      return `rgba(70, 130, 220, ${(0.05 + 0.33 * age).toFixed(2)})`; // newer is stronger
    };

    const decorations: vscode.DecorationOptions[] = [];
    for (let i = 0; i < editor.document.lineCount; i++) {
      const line = lines[i]; // missing for the empty line after a final newline
      const text = !line || isUncommitted(line.commit.sha)
        ? NBSP.repeat(width - 1)
        : `${NBSP}${isoDate(line.commit.time)}${NBSP}${fit(line.commit.author, nameWidth)}`;
      decorations.push({
        range: new vscode.Range(i, 0, i, 0),
        renderOptions: {
          before: {
            contentText: text,
            color: new vscode.ThemeColor('gitelligent.annotationForeground'),
            backgroundColor: line && background(line),
            width: `${width}ch`,
            margin: '0 1ch 0 0',
            fontStyle: 'normal',
            fontWeight: 'normal',
          },
        },
      });
    }
    editor.setDecorations(this.type, decorations);
  }

  private forget(key: string): void {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    this.annotations.delete(key);
  }

  private updateContext(): void {
    const document = vscode.window.activeTextEditor?.document;
    void vscode.commands.executeCommand('setContext', 'gitelligent.annotated', !!document && this.isAnnotated(document));
  }

  dispose(): void {
    this.timers.forEach(t => clearTimeout(t));
    this.disposables.forEach(d => d.dispose());
  }
}
