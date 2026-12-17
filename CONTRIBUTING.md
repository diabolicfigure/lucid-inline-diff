# Contributing to Lucid Inline Diff

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Reporting a bug

Open an issue with:

- your VS Code version and operating system,
- whether the proposed API is enabled (see the README),
- what you expected and what happened,
- the steps to reproduce it, if you can,
- which agent made the edit (Claude Code or another tool),
- the output of **Lucid Inline Diff: Show Log**, if it shows anything relevant.

Please remove anything private from logs before you post them.

## Development setup

Requirements: Node.js 22 or later and VS Code 1.95 or later.

```sh
npm install
npm run check     # typecheck, lint and tests
npm run build     # bundle to dist/extension.js
npm run package   # build a .vsix
```

To try your changes, open the folder in VS Code and press <kbd>F5</kbd>. The **Run Extension** launch configuration builds the extension and starts an Extension Development Host with the proposed API enabled. Open any project in it, run `claude` in its terminal and ask for an edit.

`npm run test:e2e` runs the end-to-end tests inside a real VS Code (downloaded on first run, or the one in `VSCODE_PATH`).

## Project layout

| Path | What it holds |
| --- | --- |
| `src/core/` | Pure logic: line diffing (`hunks.ts`), text decoding (`text.ts`), source attribution (`attribution.ts`), the change store (`store.ts`) and the `argv.json` edit that turns on review blocks (`argv.ts`). |
| `src/hookServer.ts` | The local HTTP server that receives hook calls. |
| `src/hooksInstaller.ts` | Adds and removes the hooks in `.claude/settings.local.json`. |
| `src/ui/` | Editor decorations and review blocks (`editorView.ts`, with layout rules in `layout.ts`), CodeLens, the review bar and the Agent Changes view. |
| `src/extension.ts` | Activation, commands and wiring. |
| `test/` | Unit and integration tests. They run under `node:test` with a small mock of the `vscode` module, so no VS Code instance is needed. |
| `test/e2e/` | End-to-end tests that drive the extension inside a real VS Code. |
| `package.nls.json` | User interface strings for `package.json`. The extension is English only. |

## Pull requests

- Keep each pull request focused on one change.
- Add or update tests for behaviour changes. `npm run check` must pass.
- Write user-facing text in plain English and wrap it in `vscode.l10n.t` (code) or a `%key%` placeholder (`package.json`).
- Describe user-visible changes in the pull request, so they can go into the release notes.

## Code of conduct

Be kind and assume good intent. Harassment or personal attacks are not tolerated.
