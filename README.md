# Beads for Obsidian

A **desktop-only** Obsidian plugin that renders a **live, clickable pane** for the
[Beads (`bd`)](https://github.com/gastownhall/beads) issue tracker — and does *real*
integration: click any issue to **edit it in a tab**, with typed properties and
markdown text fields, and save straight back to `bd`.

No Obsidian + Beads plugin existed before this one — it fills a genuine gap for anyone
who tracks work in `bd` and lives in Obsidian.

![Beads pane demo](assets/demo.gif)

## Features

- 🗂️ **Ready-first, tabbed pane** — a native `ItemView` with **Ready · In progress ·
  Blocked · Closed** tabs (each with a live count), so you open straight to *what you
  can do right now*. Only the active tab hits `bd`, and each paginates with **Load
  more**, so the pane opens fast even with thousands of closed issues. Blocked rows show
  a `⛓ n` hint.
- 📝 **Rendered markdown text** — the description, design, notes, and acceptance
  criteria render as markdown (like `bd show`). Click one (or its pencil) to edit the
  raw text; Escape or click away to go back to the preview. Empty extra fields sit
  behind a `+ Notes` / `+ Design` / `+ Acceptance criteria` button.
- 🔎 **Filter the pane** — the funnel icon opens an **assignee / type / labels** filter
  bar (labels are AND: a bead must carry every chosen label). Filters apply to every
  tab and its count, and are remembered with the workspace. **Assignee** is a text box:
  type any name and press Enter (or pick a suggestion); the **×** inside the box — or
  Enter on an empty box ("Anyone") — clears it. An exact match is always offered first. Names you use are remembered and listed first — **×** removes one from
  your list; bd's other assignees follow (`bd count --by-assignee`) — **×** hides one.
  Hide many at once with **Settings → Hide assignees matching** (one per line, `*`
  wildcard, e.g. `harness-*`). Esc closes the suggestions, Esc again (or clicking away)
  restores the applied value. Types and labels come from `bd types` / `bd label list-all`.
- ✏️ **Edit in a tab** — click a row and the bead opens like a note (not a popup): a
  title, a **Properties** panel of typed controls (status — set it to `closed` to close,
  or back to `open` to reopen — priority, type, assignee, labels) and **markdown text
  fields** (description, design, notes, acceptance criteria) that render as preview and
  open for editing on click. Save (or ⌘/Ctrl-S) writes only the changed fields via
  `bd update`. Dependencies (**Blocked by** / **Blocks**, with parent, child and other
  links under their own headings) and the **comment thread** (rendered markdown) show
  below: add a blocker by searching your beads (`bd dep add`), remove one with its
  **×** (`bd dep remove`), and add a comment (`bd comments add`).
- 🧬 **Lineage graph** — the git-fork button in the editor (or *Beads: Show lineage of
  current bead*) opens a navigable graph of everything the bead depends on (left) and
  everything that depends on it (right), transitively. Click a bead to re-centre,
  click the centre bead (or ⌘/Ctrl-click any) to open it, drag to pan, scroll to zoom;
  wide fan-outs fold into "+N more".
- ⚡ **New bead** — *Beads: New bead* (or the `+` in the pane) opens the same editor,
  blank (`bd create`).
- ✂️ **Bead from selection** — select text in a note and run *Beads: Create bead from
  selection* (or use the editor right-click menu). The first line becomes the title. A
  longer selection also goes in the description in full; every description ends with a
  link back to the note. The selection is replaced by the new bead's id; if bd fails, the
  note is left alone.
- 📄 **Live `beads` code blocks** — embed a query in any note (Dataview-style) and get
  the same clickable rows inline. See [Embedding queries](#embedding-queries-in-notes).
- 🔗 **Bead IDs in notes are links** — write `demo-a1b` (or a child, `demo-a1b.1`) in
  any note and it opens the bead when clicked, with its title and status on hover, in
  reading view and Live Preview. See [Bead links in notes](#bead-links-in-notes).
- 🔢 **Status-bar count** — an ambient `● N ready` even when the pane is closed.
- 🗃️ **Multiple projects** — keep several `bd` workspaces and switch between them with
  *Beads: Switch project* or the dropdown in the pane header. See
  [Multiple projects](#multiple-projects).
- 🟢 **Live updates** — with Beads 1.3's events journal on, the pane follows `bd`'s own
  change feed and updates the moment a bead changes, from any terminal or agent. Without
  it, the pane refreshes on an interval and whenever `.beads/` changes on disk. See
  [Live updates](#live-updates).
- ⚙️ **Near-zero setup** — if your vault folder itself contains a `.beads/` and no
  project is set, it is added as your first project on load.

## Requirements

- **Obsidian desktop** — the plugin shells out to a local binary via Node's
  `child_process`, which is unavailable on mobile. `isDesktopOnly` is set.
- **The `bd` CLI** — install [Beads](https://github.com/gastownhall/beads) and make
  sure `bd` is on your `PATH` (or set an explicit path in settings).

## Installation

### Community plugins

Settings → Community plugins → Browse → search **"Beads"** → Install → Enable.

### Manual

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest
   [release](https://github.com/Rome-1/obsidian-beads/releases).
2. Copy them into `<your-vault>/.obsidian/plugins/beads-pane/`.
3. Reload Obsidian and enable **Beads** under Community plugins.

## Usage

1. On first run, the plugin adds every bd project it finds in your vault's folder,
   the folders above it, and two levels of folders inside it (skipping dot-folders
   and `node_modules`). If it found none, or yours lives elsewhere, open
   **Settings → Beads**, click **Add project**, and enter the project folder or its
   `.beads/` folder. **Find projects** looks again. **Check bd version** confirms
   `bd` is reachable.
2. Open the pane: click the **list-checks** ribbon icon, or run **"Beads: Open pane"**
   from the command palette. Switch tabs (Ready / In progress / Blocked /
   Closed) and use **Load more** to page through long lists.
3. Click a row to open the bead in an editor tab. Edit the title, the properties
   (**status** — set it to `closed` to close, or back to `open` to reopen — priority,
   type, assignee, labels) and the description, then **Save** (or ⌘/Ctrl-S).
   Dependencies and the comment thread show below, where you can add or remove a
   blocker and add a comment.
4. Add new work anytime with **"Beads: New bead"** (bind it to a hotkey) or the `+` in
   the pane header.

## Multiple projects

Each project has a name and a path to its project folder or `.beads/` folder. Add,
rename, and remove projects under **Settings → Beads → Projects**. Each name must
be unique. The pane, its filters and counts, the status bar, and live updates
all follow the **active** project. Switch with **Active project** in settings,
*Beads: Switch project*, or the dropdown that appears in the pane header once you
have two or more projects. With more than one, the status bar names the active project.

A bead editor or lineage tab stays with the project it was opened from, so switching
doesn't change what an open tab shows. Such a tab updates live only while its project
is the active one.

## Embedding queries in notes

Put a fenced `beads` code block in any note to render a live, clickable list right
where you're thinking. One directive per line:

````markdown
```beads
ready
```
````

````markdown
```beads
query: status=open AND priority<=1
limit: 10
```
````

Accepted directives:

| Directive | Meaning |
| --- | --- |
| `ready` | Unblocked, actionable issues (`bd ready`). |
| `blocked` | Issues waiting on dependencies (`bd blocked`). |
| `list` | All open issues (`bd list`). |
| `query: <expr>` | A [bd query](https://github.com/gastownhall/beads) expression, e.g. `status=open AND priority<=1`. |
| `limit: <n>` | Max rows (clamped to 50). |
| `project: <name>` | Read from this project instead of the active one. An unknown name is an error. |

Embeds re-run when the note renders and when beads change (coalesced to at most twice a
second) — never on a timer — and share a global read cache, so many blocks won't hammer
`bd`. Live changes come from the active project, so a block pinned to another project
with `project:` re-runs only when the note renders.

## Bead links in notes

Any bead ID in a note, such as `demo-a1b` or `demo-a1b.1`, turns into a link: click it
to open the bead, hover it for its title and status. It works in reading view and Live
Preview; in Live Preview, the ID your cursor is on stays plain text so you can edit it.
IDs in code, in existing links and URLs, and in frontmatter stay as they are, and so
does anything that only looks like an ID (`demo-zzz` when no such bead exists).

Each project's IDs link, whatever project is active: an ID opens in the project whose
issue prefix it carries. If two projects share a prefix, the active one wins. The plugin
reads each project's prefix once, then asks `bd` about the IDs on screen in a few
batched calls, so a note with hundreds of IDs costs a handful of `bd` runs. Links follow
[live updates](#live-updates) for the active project; other projects' links catch up
whenever the active project changes or you switch projects, and the pane's refresh
icon re-checks them all. Turn links off in **Settings → Beads → Link bead IDs in notes**.

## Live updates

[Beads 1.3.0](https://github.com/gastownhall/beads/releases/tag/v1.3.0) can keep an
ordered **events journal**: every change made through `bd` is recorded, with the bead's
full new state, in the same transaction as the change. When the journal is on, the
plugin runs one `bd events tail --follow` and applies each record to what is on screen:

- Edits to a bead you can see (title, priority, labels, status) are patched in place,
  with no `bd` call.
- A bead that stops belonging to a tab (closed, claimed, newly blocked) leaves it at once.
- Only when `bd` has to decide membership (is this bead now ready?) does the visible tab
  re-read, once per burst of changes. Tab counts re-read only when a status can have moved.
- An open bead editor reloads when its bead changes. If you have unsaved edits it keeps
  them and says the bead changed; **Revert** loads the new version.
- The small dot beside the pane title is filled green while live.

The journal is **off by default**, and turning it on is a workspace-wide choice: `bd
config set events-journal true` writes `.beads/config.yaml`, so every `bd` command in
that workspace, agents included, is journaled from then on (and every clone, if the file
is committed). So the plugin never turns it on by itself. With bd 1.3.0+ and the journal
off, the pane offers it once; **Turn on…** explains the effect and asks first. You can
also turn it on in **Settings → Beads → Live updates**, or from a terminal. Turn it off
with `bd config set events-journal false`; the plugin notices and goes back to polling.

Some changes never reach the journal: `bd dolt pull` and other syncs, `bd sql`, and a
switch to another clone (each clone numbers its own journal). While live, the plugin
checks the workspace's Dolt commit every **Auto-refresh interval** seconds (one cheap
`bd vc status`); if it moved with no journal record to explain it, the pane rebuilds from
current state. A sync that lands in the same interval as a local write can't be told
apart this way, and a defer date passing changes Ready without any record, so the pane
also re-reads every tenth check (every 5 minutes by default). If the plugin falls behind the journal's retention window (7 days or
100,000 records by default, for example after the computer sleeps for a week), `bd`
reports the gap and the plugin rebuilds, then follows from the newest record.

The follow process is a long-lived `bd`: near-zero CPU, but it holds `bd`'s working set
(about 150 MB with an embedded store). With older `bd`, or the journal off, the plugin
behaves as before: it re-reads on an interval and when `.beads/` changes on disk.

The plugin does not use `bd serve`. It adds nothing over `bd events tail` for a single
local reader, it is still in preview, and today it refuses the default embedded store.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| Active project | *(first project)* | The project the pane, status bar, and live updates follow. |
| Projects | *(found on first run)* | A name and an absolute path to the project folder or its `.beads/` folder. **Find projects** adds bd projects in, above, or up to two levels inside the vault's folder. **Check bd version** runs `bd --version` in the entered folder. |
| `bd` binary path | `bd` | Path to the `bd` executable. If not found, use the full path from `which bd` (see Troubleshooting). |
| Auto-refresh interval | `30` | Seconds between refreshes (`0` disables). With live updates on, how often to check for changes the journal can't see, such as a sync. |
| Live updates | — | Shows whether the pane is following the events journal, and offers to turn it on. |
| Link bead IDs in notes | on | Bead IDs in notes open the bead on click and show its title and status on hover. |
| Hide assignees matching | *(empty)* | bd assignees the pane's assignee box won't suggest — one per line, `*` wildcard (e.g. `harness-*`). The × on a suggestion adds its name here. |

## Troubleshooting

- **"bd binary not found" / the pane is empty and *Check bd version* fails.** GUI-launched
  apps often don't inherit your shell `PATH`, so the default `bd` can't be resolved. Run
  `which bd` in a terminal and paste the full path into **Settings → Beads → bd binary
  path**.
- **"No bd database here."** Set the path to your `bd` project folder or its `.beads/` folder.
- **`bd` won't close a blocked issue.** It won't close an issue that still has open
  blockers; the error is shown as a notice. Close its blockers first (the editor tab
  lists them under **Blocked by** — click one to jump to it).
- **The pane didn't update after a CLI change.** Without live updates it refreshes on an
  interval and when `.beads/` changes on disk; hit the refresh icon to force it. Hover
  the dot beside the pane title to see which mode it is in and why. With bd 1.3.0+, turn
  on [live updates](#live-updates).
- **The status bar says "● bd error".** `bd` failed (not found, or the store is broken).
  Hover it for the message, and use **Check bd version** in settings to check the executable.

## Security

- The plugin runs the `bd` binary you configure, in the project directories you configure —
  the same trust model as the [Shell commands
  plugin](https://github.com/Taitava/obsidian-shellcommands). Point it only at a `bd`
  you trust.
- Commands are invoked with `execFile` (or `spawn`, for the one long-lived
  `bd events tail`) and an **argument array** — never a shell string — so issue IDs and
  other values can't inject shell metacharacters.
- Bead text is treated as untrusted, since it can come from anyone who writes to the
  workspace, including by sync. Titles render as plain text. Descriptions, other text
  fields and comments render as markdown through a bundled parser, not Obsidian's note
  renderer, so no other plugin sees bead text (no `dataviewjs` blocks or Dataview inline
  queries run) and nothing from the vault is embedded (`![[note]]` is just a link). Raw
  HTML shows as text, links other than http(s) and mailto are reduced to text, and a
  `[[wikilink]]` opens only if the note exists: clicking one never creates a note.
  Markdown images from http(s) still load, as in any note. To let plugins such as
  Dataview run on bead text anyway, turn on "Render bead text with Obsidian's renderer"
  in settings; only do that if you trust everyone who writes to the beads database.
  Data-controlled values are also passed after a `--` sentinel (or as
  `--flag=value`) so they can't be reparsed as `bd` flags.
- The plugin runs `bd` against whatever `.beads/` your projects point at, including
  the ones it found around the vault on first run or through **Find projects**, and
  linking bead IDs reads every project, not only the active one. It never executes
  anything *from* the dataset — but that means you trust `bd`'s own parsing of that
  database, as with any `bd` invocation. Remove any found project you don't want.
- What Obsidian's plugin review flags, and why: **process execution** (`child_process`)
  is how the plugin talks to `bd`; **filesystem access** (`fs`) looks for `.beads/` folders around the
  vault, checks that a project folder has one, and watches it for changes; **clipboard** is write-only, for the
  editor's copy-ID button. The plugin makes no network requests.
- Releases are built by GitHub Actions from the tagged source, with a provenance
  attestation for `main.js` and `styles.css`. To check a download:
  `gh attestation verify main.js --repo Rome-1/obsidian-beads`.

## Development

```bash
npm install
npm run dev     # esbuild watch → main.js
npm run build   # typecheck + production bundle
npm test        # unit tests, plus integration tests when bd is on PATH (or BD_BIN)
```

`npm test` needs Node 22.6 or later, which runs the TypeScript tests directly.

To test against a real vault, symlink or copy `main.js`, `manifest.json`, and
`styles.css` into `<vault>/.obsidian/plugins/beads-pane/`.

## Prior art (inspiration)

- **[Taitava/obsidian-shellcommands](https://github.com/Taitava/obsidian-shellcommands)**
  — the canonical desktop-only `child_process` pattern.
- **Beads** — `bd --help`, `bd list --json`, `bd show --json`, `bd close`.
- High-star pane/view plugins (Kanban, Tasks, Dataview) for `ItemView` and
  workspace-leaf conventions.

## License

MIT © Rome-1
