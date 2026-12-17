# Lucid Inline Diff

Review what an AI coding agent changed, right where it changed it.

When [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) (or any agent that can call a URL) edits a file, Lucid Inline Diff shows the edit inside your normal editor: added lines in green, deleted lines in red in the place they used to be, and **Keep** / **Undo** on every change. No separate diff tab, no copy of the file.

![Claude Code's edits reviewed in place: deleted lines in red, added lines in green, Keep and Undo above each change, the changed-file counter with Keep File / Undo File in the editor title, change counts on each file in the Explorer, and the review bar at the bottom](images/review.png)

## Features

- **Inline review.** Every change gets a bar right above it with who made it, how many lines it adds and removes, which change of the file it is (for example `2/5`), and **Keep** and **Undo** buttons. Deleted lines stay visible in place until you decide. Edits show as soon as the agent writes them, not when it finishes.
- **Buttons at both ends of long changes.** When you scroll through a long change and its top leaves the screen, **Keep** and **Undo** also appear at its bottom. They are never left in the middle of your code.
- **You stay where you are.** Keep and Undo do not move the caret or jump to the next change. When the agent edits several files, the extension does not pull you from tab to tab: it opens the first edited file only if no file is open, and the review bar takes you to the rest.
- **File-level actions.** **Keep File** and **Undo File** in the editor title, with ‹ › to move between changed files.
- **Easy to find.** Every changed file carries a badge with its number of changes in its editor tab and in the Explorer, the way Git marks modified files. In the scroll bar, each change is a bright full-width mark you can click to jump to it.
- **Review bar.** The status bar shows who made the pending changes, which changed file you are in (for example *File 2 of 10*), how many changes it has and how many there are in all, with **Keep All** and **Undo All**.
- **Source of every change.** Each change is labelled with where it came from: the agent's name (for example *Claude Code* or *Codex*), *You* when you edited inside a pending change, or *External* when another tool changed the file on disk. Your own typing outside pending changes is never turned into something to review.
- **The agent hears about it.** When you undo an edit, the agent is told on your next message, so it does not quietly write it back.
- **Large files.** Files up to 10 MB are tracked by default, and the limits can be changed. When a change is too big to draw as a review block, it is shown with a marker, with **Keep** and **Undo** above it and the file's buttons in the editor title.
- **Your colors.** Run **Lucid Inline Diff: Theme & Colors** to change every color with color pickers and a live preview, or pick a preset. Themes can set the colors too.
- **Safe with real files.** Line endings (CRLF/LF), UTF-8 byte order marks, new files, deleted files and files that change while VS Code is closed are all handled. Binary and non-UTF-8 files are skipped.

## How it works

The agent writes to disk first, as it normally does. Lucid Inline Diff keeps a copy of each file from just before the agent's first edit (the *baseline*) and shows the difference between that copy and the file as it is now.

- **Keep** accepts a change into the baseline. The file is not touched.
- **Undo** puts the baseline's lines back into the file and saves it.

Claude Code talks to the extension through three [HTTP hooks](https://docs.claude.com/en/docs/claude-code/hooks):

| Hook | What the extension does |
| --- | --- |
| `PreToolUse` (`Edit`, `Write`, `MultiEdit`) | Saves the file's content before the agent writes it. |
| `PostToolUse` (same tools) | Reads what the agent wrote and confirms it as changes to review. Edits already show as soon as the file changes on disk. |
| `UserPromptSubmit` | Tells the agent which of its edits you undid since its last turn. |

The hooks only observe. They never block, approve or alter an edit, so Claude Code's own permission prompts work as before. The hook server listens on `127.0.0.1` only, on a URL that holds a random per-workspace token.

### What happens to an edit when something goes wrong

The extension never writes the agent's edit; the agent does. So the edit is in the file whatever the review shows:

- **The review cannot be drawn** (the editor API is off, a block fails to load, the file has thousands of changes): the change falls back to a red marker with Keep / Undo buttons above it. The file already holds the edit.
- **The file cannot be reviewed** (larger than `maxFileSizeKB`, binary, not UTF-8): the edit is saved in the file and a warning names the file. It is just not offered for Keep / Undo.
- **VS Code is closed or the hook server is unreachable**: Claude Code carries on and writes the file; nothing is reviewed.
- **Undo while the file is changing** (the agent is still writing it): Undo only writes over the exact text the review showed. If the file changed in between, nothing is written, the change stays pending, and a warning asks you to try again.
- **Undo cannot write** (read-only file, disk full): a warning says why and the change stays pending.
- **The file has unsaved typing when the agent edits it**: VS Code keeps showing your text, while the agent's edit is on disk. A warning says so; *File: Revert File* shows the agent's edit, *Save* keeps yours.

Keep never touches the file. Undo and Undo File are the only actions that write.

## Install

Lucid Inline Diff is installed from a `.vsix` file. It uses a proposed VS Code API, so it cannot be published to the Visual Studio Marketplace.

1. **Get the `.vsix`.** Download it from the [Releases](https://github.com/diabolicfigure/lucid-inline-diff/releases) page, or build it yourself (Node.js 20 or later):

   ```sh
   git clone https://github.com/diabolicfigure/lucid-inline-diff.git
   cd lucid-inline-diff
   npm ci
   npm run package   # writes lucid-inline-diff-<version>.vsix
   ```

2. **Install it.** In VS Code, open the Extensions view, click **…** at the top, choose **Install from VSIX…** and pick the file. Or run:

   ```sh
   code --install-extension lucid-inline-diff-0.2.1.vsix
   ```

3. **Turn on review blocks (recommended).** The bar with **Keep** / **Undo** above each change, and the deleted lines in place, use VS Code's `editorInsets` API, which is still a *proposed* API and is off until you allow it. Run **Lucid Inline Diff: Turn On Review Blocks** (the extension also offers it the first time there is a change to review). It opens `argv.json` (**Preferences: Configure Runtime Arguments**) and adds this line:

   ```jsonc
   {
     // ...
     "enable-proposed-api": ["caspian1000-dev.lucid-inline-diff"]
   }
   ```

   Save the file, then quit VS Code completely and open it again. When you work in a remote (SSH, a dev container), do this in the VS Code on your own computer: `argv.json` belongs to the editor, not to the remote.

   Without this step the extension still works: each change gets a label at the end of its first line and **Keep** / **Undo** buttons above it, and deleted lines show as a red marker line with the old text in its hover. Run **Lucid Inline Diff: Show Status** to see which of the two you have.

4. **Add the hooks.** Open your project. The extension offers to add its hooks the first time; you can also run **Lucid Inline Diff: Add Claude Code Hooks**. They are written to `.claude/settings.local.json`, in the folder you opened and, if that folder is inside a Git repository, at the repository root too, because Claude Code reads its settings from the folder it runs in. Other settings in those files are left alone. `settings.local.json` is meant to stay out of Git; check that your `.gitignore` covers it.

5. Restart any Claude Code session that is already running, so it loads the hooks.

Claude Code can now edit files as usual, and each change shows up ready to review.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| <kbd>Alt</kbd>+<kbd>Y</kbd> / <kbd>Alt</kbd>+<kbd>N</kbd> | Keep / undo the change the caret is in |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>Y</kbd> / <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd> | Keep / undo the whole file |
| <kbd>Alt</kbd>+<kbd>J</kbd> / <kbd>Alt</kbd>+<kbd>K</kbd> | Next / previous change (continues into the next file) |
| <kbd>Alt</kbd>+<kbd>]</kbd> / <kbd>Alt</kbd>+<kbd>[</kbd> | Next / previous changed file |

On macOS, <kbd>Alt</kbd> is <kbd>⌥ Option</kbd>. The editor shortcuts are active only while the current file has pending changes. You can rebind all of them in **Keyboard Shortcuts**.

## Settings

Open **Settings** and search for *Lucid Inline Diff*, or add these to `settings.json`.

| Setting | Default | Description |
| --- | --- | --- |
| `lucidInlineDiff.deletedLines` | `inline` | `inline` shows a review block above each change (needs step 3 of Install). `marker` shows a red line with the old text in its hover, a label and **Keep** / **Undo** buttons above the change. |
| `lucidInlineDiff.openOnEdit` | `whenNoEditorOpen` | When an agent edits a file: `whenNoEditorOpen` opens the first edited file only if no file is open, `always` opens every edited file, `never` opens nothing. |
| `lucidInlineDiff.trackOutsideWorkspace` | `false` | Also track agent edits to files outside the open folders. |
| `lucidInlineDiff.promptForHooks` | `true` | Offer to add the Claude Code hooks when a workspace does not have them. |

### Limits

The defaults are high so that big files and big changes are still reviewed. Lower them if a very large file makes the editor feel slow.

| Setting | Default | Description |
| --- | --- | --- |
| `lucidInlineDiff.maxFileSizeKB` | `10240` (10 MB) | Files larger than this are not tracked at all. |
| `lucidInlineDiff.maxReviewBlocks` | `200` | Most review blocks in one editor. A file with more changes shows them with markers; **Keep** and **Undo** stay in CodeLens and the editor title. |
| `lucidInlineDiff.maxDeletedLinesPerBlock` | `1000` | A change that deleted more lines than this shows a marker instead of a review block. Its hover shows the first 200 deleted lines. |
| `lucidInlineDiff.diffTimeoutMs` | `3000` | How long a diff may take. A diff that takes longer shows the changed region of the file as one change, which you can still keep or undo. |
| `lucidInlineDiff.bottomButtonsMinLines` | `4` | Changes with at least this many added lines also get **Keep** / **Undo** at their bottom once their top has scrolled out of view. |

### Colors

The easiest way: open the Command Palette (<kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>) and run **Lucid Inline Diff: Theme & Colors**. It lists every color with a color picker, an opacity slider and a reset button, shows a live preview, and offers presets (*Classic*, *Graphite*, *Ocean*, *Vivid*). Changes apply at once.

The panel writes to `workbench.colorCustomizations` in your user settings, where you can also edit them by hand, and color themes can set them too. For example:

```jsonc
"workbench.colorCustomizations": {
  "lucidInlineDiff.addedLineBackground": "#2ea04326",
  "lucidInlineDiff.removedLineBackground": "#f8514926",
  "lucidInlineDiff.barBackground": "#1e1e1e",
  "lucidInlineDiff.keepButtonBackground": "#0e639c",
  "lucidInlineDiff.keepButtonHoverBackground": "#1177bb"
}
```

To change them for one theme only, nest them: `"[Default Dark Modern]": { "lucidInlineDiff.barBackground": "#000000" }`.

| Color | Default | What it paints |
| --- | --- | --- |
| `lucidInlineDiff.addedLineBackground` | the theme's diff green | Background of added lines |
| `lucidInlineDiff.addedLineBorder` | the theme's gutter green | Bar on the left of added lines |
| `lucidInlineDiff.removedLineBackground` | the theme's diff red | Background of deleted lines in a review block |
| `lucidInlineDiff.removedLineBorder` | the theme's gutter red | Bar on the left of deleted lines, and the marker line |
| `lucidInlineDiff.barBackground` | `#000000` | Background of the bar above each change |
| `lucidInlineDiff.barForeground` | `#e8e8e8` | Text of the bar |
| `lucidInlineDiff.barBorder` | `#ffffff24` | Border of the bar |
| `lucidInlineDiff.addedCountForeground` | `#3fb950` | The `+N` count in the bar |
| `lucidInlineDiff.removedCountForeground` | `#f85149` | The `−N` count in the bar |
| `lucidInlineDiff.keepButtonBackground` | `#238636` | **Keep** button |
| `lucidInlineDiff.keepButtonHoverBackground` | `#2ea043` | **Keep** button under the mouse |
| `lucidInlineDiff.keepButtonForeground` | `#ffffff` | **Keep** button text |
| `lucidInlineDiff.undoButtonBackground` | `#262626` | **Undo** button |
| `lucidInlineDiff.undoButtonHoverBackground` | `#363636` | **Undo** button under the mouse |
| `lucidInlineDiff.undoButtonForeground` | `#ededed` | **Undo** button text |
| `lucidInlineDiff.overviewRulerAdded` | `#3fb950` | Marks for added lines in the scroll bar |
| `lucidInlineDiff.overviewRulerRemoved` | `#f85149` | Marks for deleted lines in the scroll bar |
| `lucidInlineDiff.changedFileForeground` | `#d2a8ff` | Name and change-count badge of changed files in tabs and the Explorer |

## Commands

All commands are under **Lucid Inline Diff** in the Command Palette: Keep/Undo Change, Keep/Undo File, Keep/Undo All, Next/Previous Change, Next/Previous Changed File, Open Changed File, Theme & Colors, Add/Remove Claude Code Hooks, Copy Hook URL, Turn On Review Blocks, Show Status and Show Log.

## Which agents it works with

- **Claude Code**, in the terminal (CLI) or in its VS Code extension: out of the box. Both read the hooks from `.claude/settings.local.json`.
- **Any other agent or tool that can make an HTTP request** before and after it writes a file, for example through its own hook or plugin system, or a small wrapper script. See [Other agents](#other-agents).
- Agents that offer no way to run something around their file edits are not detected as agents. Changes they make to a file that already has pending changes show up as *External*; other files they change are not shown.

## Other agents

Any tool that can send an HTTP request can use the same review flow. Run **Lucid Inline Diff: Copy Hook URL** and `POST` JSON to it:

```sh
# Before writing the file
curl -s -X POST "$HOOK_URL" -H 'Content-Type: application/json' \
  -d '{"hook_event_name":"PreToolUse","tool_name":"Edit","agent":"My Agent","tool_input":{"file_path":"/abs/path/to/file.ts"}}'

# ... write the file ...

# After writing it
curl -s -X POST "$HOOK_URL" -H 'Content-Type: application/json' \
  -d '{"hook_event_name":"PostToolUse","tool_name":"Edit","agent":"My Agent","tool_input":{"file_path":"/abs/path/to/file.ts"}}'
```

- `agent` names the source shown in the editor. You can send it in the `X-Inline-Diff-Agent` header instead. Without either, the source is *Claude Code*.
- `tool_name` must be `Edit`, `Write` or `MultiEdit`.
- `file_path` is resolved against `cwd` when it is relative.
- `{"hook_event_name":"UserPromptSubmit","agent":"My Agent"}` returns the notes about undone edits for that agent, in Claude Code's `additionalContext` format.
- Requests from a web browser (with an `Origin` or `Sec-Fetch-Site` header) are refused.

## Known limitations

- VS Code does not let extensions add a bar pinned under the file path, or text that changes in the editor title, as Cursor does. The file's change count is on its tab badge and in the status bar, and **Keep File** / **Undo File** are in the editor title, where they never scroll away.
- Extensions cannot draw in the minimap. Changes are marked in the scroll bar next to it instead.
- Only edits made through the hooked tools are attributed to the agent. A file the agent changes with a shell command (for example `sed` or `git checkout`) shows up as *External*, or not at all if it was never tracked.
- A rename is seen as one file deleted and another created.
- Files that are not UTF-8 text are not tracked.

- Review blocks need the proposed `editorInsets` API (see Install). Browser editors such as vscode.dev do not allow it, so they show markers.
- VS Code puts a review block after the first screen row of the line above it. When that line may wrap (`editor.wordWrap` on, as in Markdown), the change gets a marker instead, so the block never splits the line.
- Each VS Code window has its own hook URL. If you open the same folder in two windows, the most recent one receives the hooks.

## Troubleshooting

- **Keep and Undo look like small text above the change, not buttons.** Review blocks are off in this editor, and VS Code draws those buttons itself. Run **Lucid Inline Diff: Show Status**; if it says the API is off, run **Turn On Review Blocks** and restart VS Code.
- **Nothing shows when Claude Code edits.** Check that `.claude/settings.local.json` has the hooks (**Add Claude Code Hooks**) and restart the Claude Code session. **Show Log** lists every hook call.
- **A big file shows its changes without review blocks.** It has more changes, or a change with more deleted lines, than the limits above allow. Raise them in Settings, or use **Keep File** / **Undo File** in the editor title.

## Using it on a large codebase

The extension only follows files an agent edits; the size of the rest of the codebase does not matter. It never runs Git and never changes a file unless you press **Undo**. Even then, Undo first checks that the editor shows exactly the text the change was made on, and writes nothing if it does not.

A few habits keep reviews clean:

- **Commit before a long agent session.** Git stays your real safety net; Lucid Inline Diff is a review tool, not a backup.
- **Keep or undo before switching branches, pulling or stashing.** If Git rewrites a file that has pending changes, the difference shows up as *External*, and **Undo File** would put back the content from before the agent's edit over what Git wrote.
- **Edits the agent makes through shell commands** (`sed`, scripts, code generators, formatters) are not seen as agent edits. Review them with `git diff`.

## Privacy

Everything stays on your machine. The extension makes no network requests; its only server listens on `127.0.0.1`. File contents are kept in VS Code's workspace storage until you keep or undo the changes.

## Development

```sh
npm ci
npm run check     # typecheck, lint and unit tests
npm run test:e2e  # end-to-end tests in a real VS Code (its own profile; opens a window)
npm run package   # build the .vsix
```

Press <kbd>F5</kbd> in VS Code to start an Extension Development Host with the proposed API enabled. See [CONTRIBUTING.md](CONTRIBUTING.md) for details and [SECURITY.md](SECURITY.md) to report a security problem.

To publish a release, push a tag such as `v0.2.0`. The release workflow builds the `.vsix` and attaches it to a GitHub release.

## License

[MIT](LICENSE)
