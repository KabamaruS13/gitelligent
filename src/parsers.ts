export type ChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflict';

export interface FileChange {
  path: string;
  origPath?: string;
  kind: ChangeKind;
  /** Index and working tree status letters from git, '.' meaning unchanged. */
  x: string;
  y: string;
}

export interface Status {
  /** Commit HEAD points to; undefined in a repository without commits. */
  head?: string;
  /** Undefined when HEAD is detached. */
  branch?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  changes: FileChange[];
}

export interface Branch {
  /** Short name: `main`, or `origin/main` for a remote branch. */
  name: string;
  remote?: string;
  current: boolean;
  sha: string;
  upstream?: string;
  upstreamRemote?: string;
  /** Branch name on the remote, without refs/heads/. */
  upstreamBranch?: string;
  ahead: number;
  behind: number;
  upstreamGone: boolean;
}

export interface Commit {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  time: number;
  refs: string[];
  subject: string;
}

export interface ChangedFile {
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | string;
  path: string;
  origPath?: string;
}

export interface Stash {
  name: string;
  sha: string;
  time: number;
  message: string;
}

export interface BlameCommit {
  sha: string;
  author: string;
  email: string;
  time: number;
  summary: string;
}

export interface BlameLine {
  commit: BlameCommit;
  /** Line number in the commit that introduced the line, from 1. */
  origLine: number;
  /** The file's path in that commit. */
  path: string;
  /** The revision before that commit, when the file already existed. */
  previous?: { sha: string; path: string };
}

export interface Blame {
  lines: BlameLine[];
}

const US = '\x1f';
export const LOG_FORMAT = ['%H', '%P', '%an', '%ae', '%at', '%D', '%s'].join('%x1f');
export const STASH_FORMAT = ['%gd', '%H', '%ct', '%gs'].join('%x1f');
export const REF_FORMAT = ['%(HEAD)', '%(refname)', '%(objectname)', '%(symref)', '%(upstream:short)',
  '%(upstream:remotename)', '%(upstream:remoteref)', '%(upstream:track,nobracket)'].join('%1f');

export const isUncommitted = (sha: string) => /^0+$/.test(sha);

function classify(x: string, y: string): ChangeKind {
  if (y === 'D') return 'deleted';
  if (x === 'R') return 'renamed';
  if (x === 'A' || x === 'C' || y === 'A') return 'added';
  if (x === 'D') return 'deleted';
  return 'modified';
}

/** Splits off the first `count` space-separated fields; the rest (a path) may contain spaces. */
function fields(record: string, count: number): [string[], string] {
  const result: string[] = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    const next = record.indexOf(' ', at);
    result.push(record.slice(at, next));
    at = next + 1;
  }
  return [result, record.slice(at)];
}

/** Parses `git status --porcelain=v2 -z --branch`. */
export function parseStatus(output: string): Status {
  const status: Status = { ahead: 0, behind: 0, changes: [] };
  const byPath = new Map<string, FileChange>();
  const records = output.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    switch (record[0]) {
      case '#': {
        const [, key, ...rest] = record.split(' ');
        const value = rest.join(' ');
        if (key === 'branch.oid' && value !== '(initial)') status.head = value;
        if (key === 'branch.head' && value !== '(detached)') status.branch = value;
        if (key === 'branch.upstream') status.upstream = value;
        if (key === 'branch.ab') {
          status.ahead = Number(rest[0]);
          status.behind = Math.abs(Number(rest[1]));
        }
        break;
      }
      case '1': {
        const [f, path] = fields(record, 8);
        byPath.set(path, { path, kind: classify(f[1][0], f[1][1]), x: f[1][0], y: f[1][1] });
        break;
      }
      case '2': {
        const [f, path] = fields(record, 9);
        byPath.set(path, { path, origPath: records[++i], kind: classify(f[1][0], f[1][1]), x: f[1][0], y: f[1][1] });
        break;
      }
      case 'u': {
        const [f, path] = fields(record, 10);
        byPath.set(path, { path, kind: 'conflict', x: f[1][0], y: f[1][1] });
        break;
      }
      case '?': {
        const path = record.slice(2);
        // Removed from the index but still on disk: git lists it twice, for the user it is one modified file.
        if (byPath.has(path)) byPath.set(path, { path, kind: 'modified', x: 'D', y: 'M' });
        else byPath.set(path, { path, kind: 'untracked', x: '?', y: '?' });
        break;
      }
    }
  }
  status.changes = [...byPath.values()];
  return status;
}

export function parseBranches(output: string): Branch[] {
  const branches: Branch[] = [];
  for (const line of output.split('\n')) {
    if (!line) continue;
    const [head, ref, sha, symref, upstream, upstreamRemote, remoteRef, track] = line.split(US);
    if (symref) continue; // origin/HEAD
    const isRemote = ref.startsWith('refs/remotes/');
    const name = ref.replace(/^refs\/(heads|remotes)\//, '');
    branches.push({
      name, sha,
      remote: isRemote ? name.slice(0, name.indexOf('/')) : undefined,
      current: head === '*',
      upstream: upstream || undefined,
      upstreamRemote: upstreamRemote || undefined,
      upstreamBranch: remoteRef ? remoteRef.replace(/^refs\/heads\//, '') : undefined,
      ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
      behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
      upstreamGone: track === 'gone',
    });
  }
  return branches.sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
}

export function parseLog(output: string): Commit[] {
  return output.split('\0').filter(Boolean).map(record => {
    const [sha, parents, author, email, time, refs, ...subject] = record.split(US);
    return {
      sha, author, email,
      parents: parents ? parents.split(' ') : [],
      time: Number(time),
      refs: refs ? refs.split(', ') : [],
      subject: subject.join(US),
    };
  });
}

/** Parses `--name-status -z`. */
export function parseNameStatus(output: string): ChangedFile[] {
  const parts = output.split('\0');
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < parts.length;) {
    const status = parts[i++][0];
    if (status === 'R' || status === 'C') files.push({ status, origPath: parts[i++], path: parts[i++] });
    else files.push({ status, path: parts[i++] });
  }
  return files;
}

export function parseStashes(output: string): Stash[] {
  return output.split('\0').filter(Boolean).map(record => {
    const [name, sha, time, ...message] = record.split(US);
    return { name, sha, time: Number(time), message: message.join(US) };
  });
}

/** Undoes git's C-style quoting of unusual file names. */
export function unquote(name: string): string {
  if (!name.startsWith('"')) return name;
  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  const chunks: Buffer[] = [];
  for (const m of name.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) {
    if (m[1]) chunks.push(Buffer.from([parseInt(m[1], 8)]));
    else if (m[2]) chunks.push(Buffer.from([escapes[m[2]] ?? m[2].charCodeAt(0)]));
    else chunks.push(Buffer.from(m[3]));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Parses `git blame --porcelain`. */
export function parseBlame(output: string): Blame {
  interface Entry { commit: BlameCommit; path: string; previous?: { sha: string; path: string } }
  const entries = new Map<string, Entry>();
  const lines: BlameLine[] = [];
  let entry: Entry | undefined;
  let origLine = 0;
  for (const line of output.split('\n')) {
    if (line[0] === '\t') {
      if (entry) lines.push({ commit: entry.commit, origLine, path: entry.path, previous: entry.previous });
      entry = undefined;
      continue;
    }
    if (!entry) {
      const m = /^([0-9a-f]{40,64}) (\d+) \d+/.exec(line);
      if (!m) continue;
      origLine = Number(m[2]);
      entry = entries.get(m[1]);
      if (!entry) {
        entry = { commit: { sha: m[1], author: '', email: '', time: 0, summary: '' }, path: '' };
        entries.set(m[1], entry);
      }
      continue;
    }
    const space = line.indexOf(' ');
    const key = space < 0 ? line : line.slice(0, space);
    const value = space < 0 ? '' : line.slice(space + 1);
    switch (key) {
      case 'author': entry.commit.author = value; break;
      case 'author-mail': entry.commit.email = value.replace(/^<|>$/g, ''); break;
      case 'author-time': entry.commit.time = Number(value); break;
      case 'summary': entry.commit.summary = value; break;
      case 'filename': entry.path = unquote(value); break;
      case 'previous': {
        const at = value.indexOf(' ');
        entry.previous = { sha: value.slice(0, at), path: unquote(value.slice(at + 1)) };
        break;
      }
    }
  }
  return { lines };
}
