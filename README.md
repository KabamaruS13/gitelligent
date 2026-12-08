# Gitelligent

Everyday Git in one side bar, plus a Git blame column next to your code. Made for people who are used to the Git tools of the JetBrains IDEs.

![Commit panel, branches and log on the left, Git blame column in the editor](docs/screenshot.png)

## Commit

- Tick the files you want and commit exactly those. There is no separate staging step.
- Commit, Commit and Push, and Amend. `Ctrl+Enter` / `Cmd+Enter` commits from the message box.
- Click a file to compare it with the last commit. Roll back one file or all ticked files.
- Update Project (fetch, then merge or rebase), Push with a list of the commits, Fetch, Force Push with lease.
- Merges, rebases and cherry-picks with conflicts: mark files as resolved, continue or abort.

A file is always committed as it is on disk. If you stage parts of a file elsewhere, the whole file is committed here.

## Annotate with Git Blame

Right-click the line numbers, or use the person icon in the editor title. Each line shows the date and author of its last change; newer changes have a stronger background. Hover over the column for the commit message and for **Show Commit**, **Copy Hash** and **Annotate Previous Revision**. The column follows your unsaved edits.

## Branches, Log and Stashes

- Check out, create, merge, rebase, rename, push and delete branches. If local changes are in the way, Smart Checkout stashes them and brings them back.
- Browse and search commits, see the history of one file, cherry-pick, revert, reset, or branch from any commit.
- Stash, apply, pop and drop.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `gitelligent.updateMethod` | `ask` | `merge`, `rebase`, or ask every time |
| `gitelligent.confirmPush` | `true` | List the commits and ask before pushing |
| `gitelligent.annotate.colors` | `age` | `age`, `author` or `none` |
| `gitelligent.annotate.authorWidth` | `16` | Longest author name shown |
| `gitelligent.annotate.ignoreWhitespace` | `false` | Skip commits that only changed whitespace |

## Requirements

Git 2.27 or newer and VS Code's built-in Git extension, which finds repositories and handles sign-in for fetch and push. The extension collects no data.

## Development

```bash
npm install
npm test               # type check and Git tests on temporary repositories
npm run test:vscode    # tests inside an isolated VS Code; set VSCODE_PATH to use an installed one
npm run package        # builds the .vsix
```

Not affiliated with JetBrains.
