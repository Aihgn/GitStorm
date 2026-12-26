<p align="center">
  <img src="media/icon.png" alt="GitStorm" width="104" height="104">
</p>

<h1 align="center">GitStorm</h1>

<p align="center">
  <b>The JetBrains Git tool window, in Visual Studio Code.</b><br>
  A real commit graph, branch and stash management, and blame annotations —
  in the bottom panel, where your editor stays visible above it.
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=Panterosa.git-storm"><img alt="Visual Studio Marketplace" src="https://img.shields.io/visual-studio-marketplace/v/Panterosa.git-storm?label=Marketplace&color=0066b8"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=Panterosa.git-storm"><img alt="Installs" src="https://img.shields.io/visual-studio-marketplace/i/Panterosa.git-storm?color=0066b8"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-green.svg"></a>
  <img alt="Runtime dependencies: zero" src="https://img.shields.io/badge/runtime%20deps-0-brightgreen">
</p>

<p align="center">
  <img src="docs/demo-panel.png" alt="The GitStorm panel: commit graph, commit details and the repository tree" width="960">
</p>

---

## Why GitStorm

If you came to VS Code from PhpStorm, IntelliJ, or WebStorm, the Git window is
the thing you miss. VS Code's built-in Git is a staging list — it has no graph,
no branch tree, no way to squash or reword from the history.

GitStorm puts that window back:

- **It lives in the bottom panel**, next to Terminal, not in a cramped sidebar
  and not covering your code.
- **It rewrites history right from the graph — without stashing.** Reword,
  squash, drop, fixup, reorder, cherry-pick, revert and rebase run directly in
  memory even while you have staged, unstaged or untracked files.
- **It is fast, free, MIT, and complete.** Virtual scrolling, in-memory Git
  plumbing, zero runtime dependencies, no paid tier, no account, and no
  telemetry — it shells out to the `git` you already have.

---

## Install

**[Get GitStorm on the Visual Studio Marketplace →](https://marketplace.visualstudio.com/items?itemName=Panterosa.git-storm)**

From inside VS Code: open Extensions (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>),
search **GitStorm**, click Install.

From the command line:

```bash
code --install-extension Panterosa.git-storm
```

---

## Open it

Four ways, whichever is closest to hand:

1. Click the **GitStorm icon** in the status bar (bottom left) — it toggles the panel.
2. Click the **GitStorm** tab in the bottom panel, beside *Terminal* and *Problems*.
3. Click the **GitStorm icon** in the **Source Control** title bar.
4. <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> → **`Git Storm: Show Commit Graph`**.

The panel holds three views side by side: **Repository** (branches, remotes,
tags, stashes), **Log** (the graph), and **File History**.

---

## What you get

### Commit graph

A coloured lane graph across every branch, tag and remote.

<p align="center">
  <img src="docs/demo-uncommitted.png" alt="The GitStorm Log webview showing the live Uncommitted changes row, full-history search toolbar, Reflog button, and +add / -del line stats" width="960">
</p>

<p align="center">
  <img src="docs/demo-squash.png" alt="Two commits selected in the graph, with the context menu open showing Squash 2 Commits into One, Drop 2 Commits, Compare Selected Commits, and Patch export" width="960">
</p>


- **Loads instantly and stays lightweight on big repositories.** Chunked virtual
  scrolling with cached SVG lanes keeps DOM nodes constant even across 50 000+
  commits, while pages stream in on scroll.
- **Live Uncommitted Changes row at the top of the graph.** Whenever you have
  staged, modified or untracked files, an **Uncommitted changes** node appears
  above `HEAD` — click it to inspect every changed file with `+add / -del`
  stats, open diffs, stash, or discard right from the graph.
- **Instant filter & full-history search** — type to filter loaded commits, or
  press <kbd>Enter</kbd> to search the entire repository by commit message
  (`--grep`), author (`--author`), code changes (`-S`), file path, or hash.
  Toggle **1st parent** (`--first-parent`) for a clean mainline view, or click
  **HEAD** to jump back to `HEAD` anytime.
- **Full keyboard navigation** — <kbd>↑</kbd>/<kbd>↓</kbd>,
  <kbd>Shift</kbd>+<kbd>↑</kbd>/<kbd>↓</kbd>, <kbd>PageUp</kbd>/<kbd>PageDown</kbd>,
  <kbd>Home</kbd>/<kbd>End</kbd>, <kbd>Enter</kbd> to diff,
  <kbd>Ctrl</kbd>+<kbd>F</kbd> to search, <kbd>Ctrl</kbd>+<kbd>C</kbd> to copy
  hash, <kbd>Esc</kbd> to clear.
- **Commit details beside the graph** — full message, author, committer,
  clickable parents, and changed files with `+add / -del` line stats. Two
  splitters let you size the log, the message and the file list independently.
- **Right-click a commit**: show changes, compare with the working tree,
  checkout, branch or tag from here, edit the commit message (single-line or
  full multi-line editor), **fold staged changes into any commit (fixup)**,
  **undo last commit** (on `HEAD`), **move commit up / down**, cherry-pick,
  revert, drop, reset (soft / mixed / hard), copy hash / message, or **copy /
  save as `.patch`**.
- **Right-click a changed file**: open the diff, open the file in the editor,
  open the revision, restore the file to that revision, show its history, copy
  its path.
- **Select several commits** — <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+click to add,
  <kbd>Shift</kbd>+click for a range — then **compare any 2 selected commits**,
  squash them into one, drop them together, or export them as a patch.
- **Git Reflog recovery** — open **Reflog…** from the toolbar or Command Palette
  to inspect or recover commits after a hard reset, drop, or rebase.
- Double-click a commit to open everything it changed in one multi-file diff.
- Prefer a full tab? **`Git Storm: Open Commit Graph in an Editor Tab`**.

### Branches, remotes, tags, stashes

| Reference | Actions |
| :--- | :--- |
| **Local branch** | Checkout, new branch from, merge into current, rebase current onto, rename, safe/force delete |
| **Remote branch** | Checkout (creates the tracking branch), new branch from, merge, rebase |
| **Tag** | Checkout, new branch from, merge, delete |
| **Stash** | Stash with a message, apply, pop, drop, view its diff |

Branches show their upstream and live `↑1 ↓2` ahead/behind counts. Clicking a
ref scopes the graph to it.

### Blame

- **Annotate** — right-click the gutter, or the commit icon in the editor title
  bar, for a fixed-width `author · date` column in front of every line, the way
  PhpStorm's Annotate works. Each line sits on a band coloured by age, green for
  the newest commit in the file through to a muted mauve for the oldest, so what
  changed last is obvious without reading a single date and consecutive lines
  from one commit read as one block. Hover a line for commit details and quick
  actions to jump straight to that commit in the graph, open its changes, or
  copy its hash. That is the whole point: trace a line back to the change that
  caused it.
- **Inline blame** — author, relative time and subject at the end of the line
  your cursor is on (cached per file for zero-latency cursor movement), with a
  rich hover card to jump to the graph, open commit changes, or copy the hash.

<p align="center">
  <img src="docs/demo-blame.png" alt="Blame annotations in the editor gutter with a commit hover card" width="960">
</p>

### File history

Every commit that touched the active file, following renames. Click a revision
to diff it against your working copy.

---

## Rewriting history, safely — with zero stashing

<p align="center">
  <img src="docs/demo-rewrite-menu.png" alt="Right-click commit context menu showing Edit Commit Message, Fold Staged Changes into Commit (fixup), Undo Commit, Move Up/Down, Drop, and Patch export" width="960">
</p>

GitStorm rewrites history using Git's in-memory plumbing (`fast-import`,
`merge-tree`, `read-tree`, `update-ref`) rather than checking files out onto
disk. That makes rewrites **4–6× faster** and lets you rewrite commits **even
while you have staged, unstaged, or untracked changes** — no stashing or
restoring required.

- **Edit commit message (Reword)** — edits `HEAD` or any older commit without
  touching your working tree or swallowing staged files. Type a quick subject
  or click **`✎`** to open the full multi-line Subject + Body editor with an
  in-editor **`✓ Apply Commit Message`** action.
- **Squash** — combines consecutive commits into one completely in `.git/objects`
  while keeping every staged, unstaged and untracked edit intact (even edits to
  the same files).
- **Drop** — removes one or more (even non-consecutive) commits atomically in
  memory. Unrelated local edits are untouched, and non-overlapping edits on the
  same file are 3-way merged cleanly; if a dropped commit conflicts directly
  with a later commit or the exact line you are editing, the operation aborts
  atomically before touching any file or ref.
- **Fold Staged Changes into Commit (Fixup)** — stage a quick fix and fold it
  straight into an older commit on your branch while leaving all unstaged work
  on disk untouched.
- **Move Commit Up / Down** — reorder commits on the current branch without
  stashing.
- **Undo Last Commit** — soft-resets `HEAD~1` from the context menu or Command
  Palette, keeping the commit's changes staged.
- **Rebase, Cherry-Pick & Revert** — run in memory with automatic 3-way worktree
  transition so unrelated uncommitted changes stay right where you left them.

Nothing is ever pushed for you. A rewritten branch that was already pushed still
needs a force-push you make yourself.

---

## Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| `gitstorm.inlineBlame` | `true` | Show the inline blame annotation on the active line. |
| `gitstorm.graphPageSize` | `500` | Commits fetched per page. More load as you scroll, so this is a chunk size, not a ceiling. |

---

## FAQ

**Do I need to uninstall GitLens?**
No. They coexist. GitStorm's graph, panel and annotations are separate from
GitLens', though you may want to turn one extension's inline blame off so you
do not get two.

**Does it send anything anywhere?**
No. There is no telemetry, no account, and no network access of its own. Fetch,
pull and push are handed to VS Code's built-in Git extension so your existing
credentials are reused.

**Does it work with my remote / SSH / monorepo?**
It runs the `git` binary already on your PATH, so anything your `git` can do,
it can do.

**Is any feature paid?**
No. Everything above is in the MIT-licensed build.

**Does it support submodules / worktrees / partial clones?**
They are not specifically handled yet. The graph reads the repository
containing the active file, so a worktree or submodule opened as its own folder
works; nested views of both are not built.

---

## Contributing

```bash
npm install
npm test          # compiles, then runs the self-check against throwaway repos
npm run bench     # measures graph load time against generated 1k–50k commit repos
npm run demo-repo # builds a branchy repository to develop and screenshot against
```

Press <kbd>F5</kbd> for an Extension Development Host.

### Releasing

```bash
npm version patch      # the Marketplace refuses a version it already has
npm run package        # builds the .vsix
npm run publish        # builds and uploads
```

Both scripts pass `--readme-path MARKETPLACE.md`, because the listing page uses
[`MARKETPLACE.md`](MARKETPLACE.md) rather than this file — it drops the Install
and Contributing sections the Marketplace provides for itself. **Do not run
`vsce publish` directly**: it repackages from source without that flag and
quietly ships this README instead. Keep the two files in step.

All five demo screenshots live in `docs/` and are active in both files;
[`docs/CAPTURE.md`](docs/CAPTURE.md) documents each slot and how to capture
fresh shots.

`git` is invoked directly through `child_process`; historical file contents
reach VS Code's own diff editor through a `gitstorm:` read-only content
provider, so diffs, highlighting and folding are the editor's.

Issues and pull requests: **[github.com/Aihgn/GitStorm](https://github.com/Aihgn/GitStorm)**

---

## License

MIT. Free for personal and commercial use.
