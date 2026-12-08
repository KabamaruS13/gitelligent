// @ts-check
(function () {
  // @ts-ignore
  const vscode = acquireVsCodeApi();
  const $ = id => /** @type {any} */ (document.getElementById(id));

  // Kept while the panel is hidden. `checks` only holds files whose checkbox the user changed.
  const saved = Object.assign({ root: '', message: '', amend: false, draft: '', amendText: '', checks: {}, collapsed: {} }, vscode.getState());
  const save = () => vscode.setState(saved);

  let state = { root: undefined, hasHead: false, operation: undefined, changes: [] };
  let busy = false;

  const GROUPS = [
    { id: 'conflicts', title: 'Merge Conflicts', test: f => f.kind === 'conflict' },
    { id: 'changes', title: 'Changes', test: f => f.kind !== 'conflict' && f.kind !== 'untracked' },
    { id: 'untracked', title: 'Unversioned Files', test: f => f.kind === 'untracked' },
  ];

  const isChecked = f => f.kind !== 'conflict' && (saved.checks[f.path] ?? f.kind !== 'untracked');
  const selected = () => state.changes.filter(isChecked).map(f => f.path);

  function el(tag, props, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  function action(label, title, run, always) {
    const button = el('button', { type: 'button', className: always ? 'action always' : 'action', title, textContent: label });
    button.setAttribute('aria-label', title);
    button.addEventListener('click', run);
    return button;
  }

  function fileRow(f) {
    const slash = f.path.lastIndexOf('/');
    const name = el('button', { type: 'button', className: 'name', title: f.origPath ? `${f.origPath} → ${f.path}` : `${f.path} (${f.kind})` },
      el('span', { className: 'base', textContent: f.path.slice(slash + 1) }),
      el('span', { className: 'dir', textContent: slash > 0 ? f.path.slice(0, slash) : '' }));
    name.addEventListener('click', () => vscode.postMessage({ type: 'diff', path: f.path }));
    const row = el('div', { className: `file ${f.kind}` });
    if (f.kind !== 'conflict') {
      const box = el('input', { type: 'checkbox', checked: isChecked(f) });
      box.setAttribute('aria-label', `Include ${f.path}`);
      box.addEventListener('change', () => { saved.checks[f.path] = box.checked; save(); render(); });
      row.append(box);
    }
    row.append(name);
    if (f.kind === 'conflict') row.append(action('Resolved', 'Mark as Resolved', () => vscode.postMessage({ type: 'resolve', path: f.path }), true));
    else if (f.kind === 'untracked') row.append(action('✕', 'Move to Trash', () => vscode.postMessage({ type: 'delete', path: f.path })));
    else row.append(action('↶', 'Rollback', () => vscode.postMessage({ type: 'rollback', paths: [f.path] })));
    if (f.kind !== 'deleted') row.append(action('↗', 'Open File', () => vscode.postMessage({ type: 'open', path: f.path })));
    return row;
  }

  function groupRows(group) {
    const files = state.changes.filter(group.test);
    if (!files.length) return [];
    const header = el('div', { className: 'group' });
    if (group.id !== 'conflicts') {
      const on = files.filter(isChecked).length;
      const box = el('input', { type: 'checkbox', checked: on === files.length, indeterminate: on > 0 && on < files.length });
      box.setAttribute('aria-label', `Include all: ${group.title}`);
      box.addEventListener('change', () => { for (const f of files) saved.checks[f.path] = box.checked; save(); render(); });
      header.append(box);
    }
    const collapsed = !!saved.collapsed[group.id];
    const title = el('button', { type: 'button', className: 'name' }, `${collapsed ? '▸' : '▾'} ${group.title} `, el('span', { className: 'count', textContent: String(files.length) }));
    title.setAttribute('aria-expanded', String(!collapsed));
    title.addEventListener('click', () => { saved.collapsed[group.id] = !collapsed; save(); render(); });
    header.append(title);
    if (group.id === 'changes') {
      header.append(action('↶', 'Rollback Selected Files', () => vscode.postMessage({ type: 'rollback', paths: files.filter(isChecked).map(f => f.path) }), true));
    }
    return collapsed ? [header] : [header, ...files.map(fileRow)];
  }

  function render() {
    const open = !!state.root;
    $('empty').hidden = open;
    $('main').hidden = !open;
    if (!open) return;

    const list = $('files');
    const scroll = list.scrollTop;
    const rows = GROUPS.flatMap(groupRows);
    list.replaceChildren(...(rows.length ? rows : [el('div', { className: 'none', textContent: 'No local changes' })]));
    list.scrollTop = scroll;

    const op = state.operation;
    const conflicts = state.changes.some(f => f.kind === 'conflict');
    $('operation').hidden = !op;
    $('operation-text').textContent = op === 'merge' ? 'Merge in progress. The commit will include everything that is staged.' : `${op} in progress`;
    $('continue').hidden = op === 'merge';
    $('continue').disabled = conflicts;

    $('amend').checked = saved.amend;
    $('amend').disabled = !state.hasHead || !!op;
    const usable = !busy && !conflicts && (!op || op === 'merge') && saved.message.trim() && (selected().length || saved.amend || op === 'merge');
    $('commit').disabled = $('commit-push').disabled = !usable;
    $('commit').textContent = saved.amend ? 'Amend Commit' : 'Commit';
    $('commit-push').textContent = saved.amend ? 'Amend and Push' : 'Commit and Push';
    $('message').readOnly = busy;
  }

  function setMessage(text) {
    saved.message = $('message').value = text;
  }

  function commit(push) {
    if ($('commit').disabled) return;
    vscode.postMessage({ type: 'commit', paths: selected(), message: saved.message.trim(), amend: saved.amend, push });
  }

  $('message').value = saved.message;
  $('message').addEventListener('input', () => { saved.message = $('message').value; save(); render(); });
  $('message').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(false); }
  });
  $('form').addEventListener('submit', e => { e.preventDefault(); commit(false); });
  $('commit-push').addEventListener('click', () => commit(true));
  $('init').addEventListener('click', () => vscode.postMessage({ type: 'init' }));
  $('abort').addEventListener('click', () => vscode.postMessage({ type: 'abort' }));
  $('continue').addEventListener('click', () => vscode.postMessage({ type: 'continue' }));
  $('amend').addEventListener('change', () => {
    saved.amend = $('amend').checked;
    if (saved.amend) {
      saved.draft = saved.message;
      vscode.postMessage({ type: 'lastMessage' });
    } else if (saved.message === saved.amendText) {
      setMessage(saved.draft); // the old message was not edited, so bring the draft back
    }
    save();
    render();
  });

  window.addEventListener('message', ({ data }) => {
    switch (data.type) {
      case 'state': {
        state = data;
        if (!data.root) break; // still loading: keep the user's choices
        if (data.root !== saved.root) {
          if (saved.root) { saved.checks = {}; saved.amend = false; }
          saved.root = data.root;
        }
        // Forget files that are no longer changed, so they start with the default next time.
        const present = new Set(data.changes.map(f => f.path));
        for (const p of Object.keys(saved.checks)) if (!present.has(p)) delete saved.checks[p];
        break;
      }
      case 'busy': busy = data.busy; break;
      case 'lastMessage':
        if (saved.amend) { saved.amendText = data.text; setMessage(data.text); }
        break;
      case 'committed':
        saved.amend = false;
        saved.draft = saved.amendText = '';
        setMessage('');
        break;
    }
    save();
    render();
  });

  vscode.postMessage({ type: 'ready' });
})();
