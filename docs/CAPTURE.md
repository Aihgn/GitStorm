# Capturing the demo images

`README.md` and `MARKETPLACE.md` share five showcase image slots, all live for
v0.8.0:

| Slot | File | Status | What it shows |
| :--- | :--- | :--- | :--- |
| `DEMO:panel` | `docs/demo-panel.png` | Live (v0.8.0) | Full GitStorm bottom panel inside a VS Code window frame |
| `DEMO:uncommitted` | `docs/demo-uncommitted.png` | Live (v0.8.0) | Live Uncommitted changes row, search/Reflog toolbar, and `+add / -del` stats |
| `DEMO:rewrite` | `docs/demo-rewrite-menu.png` | Live (v0.8.0) | Commit context menu (Reword, Fixup, Undo, Move Up/Down, Drop, Patch export) |
| `DEMO:graph` | `docs/demo-squash.png` | Live (v0.8.0) | Multi-select Squash, Drop, Compare Selected Commits, and Patch export |
| `DEMO:blame` | `docs/demo-blame.png` | Live (v0.8.0) | Blame annotation column with green-to-mauve age bands and 3-action hover card |

Note that `docs/**` is excluded from the `.vsix`; the images are only ever
fetched over HTTP, never shipped.

Relative paths are right in both files. GitHub resolves them in the repository,
and `vsce` rewrites them into absolute `github.com/Aihgn/GitStorm/raw/HEAD/...`
URLs at package time, so the same markup serves the Marketplace listing — which
works because the repository is public. Were it ever made private again, every
one of these images would 404 for visitors.

The extension's own header icon needs none of this: it ships inside the `.vsix`
through the manifest's `icon` field.

**The listing only picks up new images when a new version is published**, since
the README is baked into the `.vsix`. Add the screenshots before the next
`npm run publish`, not after.

## Setting up the shot

This project's own history is a straight line, which makes for a dull graph.
Generate a repository built for photographing instead:

```bash
npm run demo-repo
```

It writes `~/Desktop/gitstorm-demo` (pass a path to put it elsewhere, `--force`
to replace an existing one) with a bare origin beside it, and prints a summary.
What it sets up, and why each part matters:

| In the demo repo | Shows up as |
| :--- | :--- |
| 29 commits, 4 merges, 3 lanes | A graph with actual shape |
| `main`, `feat/audit-log`, `feat/pricing` | Branches, one of them never merged |
| `main` 1 ahead / 2 behind `origin/main` | The `↑1 ↓2` badge in the tree |
| `v0.1.0`, `v1.0.0`, two remote branches | Ref chips and the Tags/Remotes nodes |
| Two stashes | A Stashes node that is not empty |
| Added, modified, deleted and renamed files | All four status colours in the file list |
| `chore: eslint, editorconfig and a CI workflow` | A commit touching 7 files — select this one for the details pane |
| `src/auth/session.js`, 26 lines by 3 authors | A blame column with real variety |

Open that folder in the Extension Development Host (<kbd>F5</kbd>), then:

1. **Disable the other Git extensions.** GitLens and its kind add their own
   status bar blame and gutter decorations, which land in the screenshot looking
   like GitStorm's — or visibly competing with it. Run *Extensions: Disable All
   Installed Extensions for this Workspace* in the Development Host. A blame
   readout in the **bottom right** of the status bar is the usual giveaway;
   GitStorm's only status bar item is the branch icon on the left.
2. Set the window to a **light-neutral dark theme** (Dark Modern) — it is what
   most people see, and the screenshots stay legible when GitHub renders them
   on a white page.
3. Zoom the window one or two steps up (<kbd>Ctrl</kbd>+<kbd>=</kbd>). Text at
   default size is unreadable once the image is scaled to 960px wide.
4. Drag the panel taller than usual, roughly a third of the window.
5. Hide anything private: the window title shows the folder path, and the status
   bar can show your branch names and account.

## The three shots

### `demo-panel.png` — the whole panel

The single most important image. Capture the **whole VS Code window**, not just
the panel, so people can see where it lives relative to their editor.

Have on screen: `src/auth/session.js` open above, the panel below with the
Repository tree expanded on the left, the graph showing its coloured lanes and
ref chips, and **`chore: eslint, editorconfig and a CI workflow` selected** —
it is the commit with seven changed files, so the details pane on the right
fills up instead of showing two rows.

### `demo-squash.png` — history rewriting

Capture the panel only, maximised so the whole graph is visible down to
`chore: scaffold the project`.

Set it up so one frame carries the whole story: click a commit,
<kbd>Shift</kbd>+click a row or two down so several rows highlight, then
right-click to open the menu showing **Squash N Commits into One…**,
**Drop N Commits…**, **Compare Selected Commits** (when 2 commits are
selected), and patch export (**Copy as Patch** / **Save Patch to File…**).
The details pane on the right lists exactly which commits are selected, so the
reader can see the selection, the action and its consequence at once.

### `demo-blame.png` — annotations

Open `src/auth/session.js` — its 26 lines were written by three different people
across the demo history, so the column is not one name repeated. Run **Annotate
with Git Blame** from the gutter context menu so the green-to-mauve age bands
show clearly, then hover a line so its commit card (**Show in Graph**,
**Show Changes**, **Copy Hash**) is showing. Crop to the editor: the annotation
column, the code, and the hover card.

## Before committing them

- Resize to **1920px wide maximum**. Anything larger just makes the repo heavy;
  the README renders them at 960.
- Run them through an optimiser (`oxipng`, TinyPNG, ImageOptim). A panel
  screenshot should land under 300 KB.
- They are not shipped in the `.vsix` (`docs/**` is excluded), but they do live
  in the repository forever, so do not commit a 4 MB screenshot.
