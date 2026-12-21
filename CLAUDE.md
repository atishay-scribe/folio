# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Folio is a macOS terminal emulator (Electron + xterm.js + node-pty) whose only departure from a regular terminal is that tabs live in a left sidebar. Everything else should behave like Terminal.app/iTerm2. The folder is still named `sidetab` (the app's original name); the product name everywhere else is Folio.

## Commands

```sh
npm install        # postinstall chmods node-pty's spawn-helper (prebuilds ship without +x → "posix_spawnp failed")
npm start          # dev mode; Dock and menu bar say "Electron" because macOS reads the name from the bundle
npm run package    # dist/Folio-darwin-arm64/Folio.app, ad-hoc signed
npm run dmg        # package + dist/Folio-<version>-<arch>.dmg (scripts/make-dmg.js, hdiutil)
npm run icon       # regenerate assets/icon.png + icon.icns from assets/icon.svg
node --check src/main.js src/agents.js src/preload.js src/renderer/renderer.js src/themes.js   # quick syntax check
```

There is no build step, bundler, linter, or test suite. The renderer loads the UMD builds of xterm and its addons straight from `../../node_modules/...` via `<script>` tags (globals like `Terminal`, `FitAddon.FitAddon`). The same relative paths work inside the packaged `app.asar`.

Packaging notes:
- `--asar.unpackDir=node_modules/node-pty` is required. node-pty execs `spawn-helper`, which can't run from inside an asar.
- The `--ignore` regex drops node-pty's Windows prebuilds, conpty, and winpty sources (about 60 MB, mostly `.pdb` debug symbols). Being unpacked, node-pty would otherwise ship whole. macOS only loads `lib/` and `prebuilds/darwin-<arch>/` (or `build/Release/` if it was compiled locally).
- The `codesign --sign -` step is required. Renaming the bundle invalidates Electron's signature, and Apple Silicon refuses to launch it.
- If the user is running `dist/.../Folio.app`, ask them to quit before running `npm run package` (it overwrites that bundle).

## Architecture

Three processes, with no framework:

- **`src/main.js`** (main process) owns everything stateful:
  - PTY sessions, keyed `"<webContents id>:<tab id>"`, so a window can only reach its own.
  - Windows and the application menu.
  - Close and quit confirmations.
  - Theme settings, persisted to `userData/settings.json`.
- **`src/preload.js`** exposes `window.folio`, a thin IPC bridge. The page is sandboxed with contextIsolation on.
- **`src/renderer/renderer.js`** (one classic script, top-level globals) owns tabs and UI:
  - xterm instances, the sidebar, find, layout, and fit.
  - The `tabs` array is in sidebar order; `placeTab()` is the only thing that reorders it, and it moves the DOM item too.
  - `tab.id` is chosen by the renderer and doubles as the PTY session id, so `byId` routes output even before `pty:create` resolves. `tab.ready` settles once the shell has spawned.

### IPC flow

- **PTY lifecycle:** `pty:create({ id, cols, rows, cwdFrom })`, `pty:write`, `pty:resize`, and `pty:close(ids)`. The last one shows a single confirmation covering every running program in those tabs, then kills them. Output comes back as `pty:data` events, coalesced per event-loop turn via `setImmediate`, then `pty:exit`.
- **Flow control:** the renderer acks each chunk with `pty:ack` from xterm's write callback. Main pauses a PTY when more than 100k characters are unacked and resumes it below 5k. That keeps `yes` and huge `cat`s from flooding xterm, and keeps ⌃C responsive.
- **Tab titles:**
  - `pty:info(ids, withCwd)` returns each session's foreground process (node-pty's `.process`, a cheap sysctl). The cwd needs `lsof` (macOS has no `/proc`), so it's only included when `withCwd` is set.
  - The renderer polls process names every 2.5s. It asks for the cwd only 300ms after Enter, for a new tab, and when a command finishes.
  - Title priority, in `displayTitle()`: custom name > OSC title > running process > cwd basename.
- **New tab in the same directory:** `pty:create({ cwdFrom })` makes main look up the parent session's cwd. The renderer first waits for the parent's `ready`.
- **Menus and keys:**
  - All shortcuts are menu accelerators in main. Clicking one sends `menu` with an action string, which the `api.onMenu` switch in the renderer dispatches.
  - `attachCustomKeyEventHandler` returns `false` for every ⌘ key so xterm never swallows them. The exceptions are ⌘←/⌘→/⌘⌫, which send `\x01`/`\x05`/`\x15`.
- **"Is something running?":** the foreground process name differs from `$SHELL`'s basename. This drives the close and quit warnings and the bold "busy" tab title.

### Things that look simplifiable but aren't

- **Activity dot** (`agentFinished`): a background tab is marked when Claude Code finishes a turn, and on nothing else. Claude Code never rings the bell or sends a notification to a terminal it doesn't recognize (`TERM_PROGRAM=Folio`), but it prefixes the OSC title with a spinner glyph while working (`◐`/`◑` in 2.1.x) and `✳` when idle. So the dot lights on a title change from a spinner prefix to `✳ `. Don't go back to marking on output or on screen changes: TUIs redraw when they lose focus, and the title spinner itself arrives as output.
- **File drops:** files dropped on the terminal paste their backslash-escaped paths through `term.paste()`, so bracketed paste applies. That's how Claude Code and Codex receive screenshots: both attach an image when its path is pasted.
  - Paths come from `webUtils.getPathForFile` in preload, because Electron removed `File.path`.
  - `shellEscape` escapes only ASCII metacharacters. macOS screenshot names contain a narrow no-break space, which shells don't split on.
  - Main cancels `will-navigate`. Without that, a file or link dropped anywhere else navigates the page away, and every tab goes with it.
- **node-pty is pinned to a 1.2 beta**: 1.1.0's macOS spawn path never closes the parent's copy of the pty's slave fd and leaks one extra `/dev/ptmx` per spawn, so every tab ever opened held about two ptys until Folio quit. macOS caps them (`kern.tty.ptmx_max`, 511 by default), and new tabs then failed. Don't go back to 1.1.0. Check `lsof -p <main pid> | grep -c ptmx` stays flat while opening and closing tabs.
- **Shell environment** (`shellEnv()`): strips variables from whatever launched Folio (npm, ELECTRON, iTerm, VS Code, Claude Code, tmux, SHLVL, PWD…). It sets `TERM=xterm-256color`, `COLORTERM=truecolor`, and `TERM_PROGRAM=Folio`, and spawns a login shell (`-l`) so PATH is right when launched from Finder.
- **WebGL:** each tab loads a `WebglAddon`. Chromium caps live contexts and drops the oldest, so `onContextLoss` disposes the addon and sets `tab.webgl = null`, and `activate()` reattaches it. xterm waits 3s for a lost context before firing that event.
- **Window title:** the renderer sets `document.title`, which the BrowserWindow mirrors.
- **Last tab and no windows:** closing the last tab closes the window. The app stays alive with no windows, like Terminal.app (`window-all-closed` has an empty handler on purpose).

### Restoring tabs after a restart

- The renderer sends its layout to main on every tab change (`session:layout`, debounced in `saveLayoutSoon()`): `{ active, tabs: [{ id, customName }] }`. Main stores the object as-is, so new per-window or per-tab fields (e.g. folders) round-trip without main changes.
- On quit (after the confirmation, while shells are still alive) and every 60s, `saveSession()` writes `userData/session.json`: each open window's layout and bounds, with `cwd` and `agent` added to each tab. Windows closed before quitting aren't saved, like Terminal.app.
- On launch, `restoreSession()` reopens those windows; each renderer fetches its saved window once with `session:take-restore` and calls `createTab({ restore })` per tab. `pty:create` gets `cwd` and `agent`.
- **Agents** (`src/agents.js`): Claude Code, Codex, Cursor's agent CLI and agy. `detectAgents()` walks the process tree under each shell (`ps -o args`, not node-pty's process name: macOS reports a symlink's target, so Claude Code shows up as `2.1.339` and Cursor's agent as `node`). The conversation id comes from, in order: `~/.claude/sessions/<pid>.json`; the session file the process holds open (Codex's rollout jsonl, Cursor's `store.db`, via lsof); the newest session file for its cwd written since it started; agy's `last_conversations.json`. Claude Code doesn't keep its transcript open, so lsof can't find it.
- A restored agent tab spawns `$SHELL -l -i -c '<resume>; exec $SHELL -l'`: the agent resumes (`claude --resume <id>`, `codex resume <id>`, `cursor-agent --resume <id>`, `agy --conversation <id>`, or the "latest in this directory" form when no id was found), and the tab becomes a normal shell when it exits. Ids are checked against `SAFE_ID` before going into the command.
- Only Claude Code has been checked against a real install. The Codex, Cursor and agy storage paths come from their docs.

### Themes

- `src/themes.js` is a UMD-style module: `require('./themes')` in main, `window.FOLIO_THEMES` in the renderer (loaded via `<script src="../themes.js">`).
- Each theme is an xterm `ITheme` (16 ANSI colors + background/foreground/cursor/selection) plus `kind: 'dark' | 'light'`.
- `chrome(theme)` derives the sidebar, header, and panel colors. `search(theme)` derives the find highlights, which must be `#RRGGBB` for xterm. A theme's own `chrome`/`search` entries override individual keys.
- Folio Dark and Folio Light carry hand-tuned `chrome` with `sidebarBg: 'transparent'` so the window's `vibrancy: 'sidebar'` shows through. Other themes paint an opaque sidebar over it.
- Main is the source of truth for the active theme:
  - Settings are either `themeMode: 'fixed'` with `theme`, or `themeMode: 'system'` with a `systemLight`/`systemDark` pair.
  - The resolved id goes into the window URL (`?theme=`), so the first paint is themed. Changes are broadcast as `theme` events.
  - `nativeTheme.themeSource` is set to the fixed theme's kind, so native menus and dialogs match.
  - `nativeTheme.on('updated')` re-broadcasts when macOS flips appearance.
- The renderer's `applyTheme()` turns each `chrome()` key into a CSS variable (`sidebarBg` → `--sidebar-bg`), sets `--term-bg`, and updates every terminal's `options.theme`. `styles.css` defines no colors of its own and uses no media queries. To add a chrome color, add a key in `themes.js` and use the matching variable in CSS.
- Menu item ids: `theme:system`, `theme:<id>`, `systemLight:<id>`, `systemDark:<id>`.

## Verifying changes

With no test suite, verify by launching the app and driving it over the Chrome DevTools Protocol. Pitfalls found the hard way:

- **Launching:**
  - Spawn the real binary, `node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`. `node_modules/.bin/electron` is a wrapper; killing it leaves the app running and holding your stdout pipe open.
  - Use a test entry (a tiny app whose `main` patches `BrowserWindow.prototype.show` to `showInactive()` and then `require`s `src/main.js`). Otherwise the window steals focus while the user is typing elsewhere, and their keystrokes land in the test terminal.
  - Call `app.setPath('userData', <scratch dir>)` right after requiring main. Otherwise tests overwrite the user's real `~/Library/Application Support/Folio/settings.json`.
  - Add `--disable-backgrounding-occluded-windows` so screenshots work when the window is covered.
- **Renderer** (`--remote-debugging-port=N`):
  - Top-level globals are reachable from `Runtime.evaluate`: `tabs`, `active`, `createTab()`, `activate()`, `displayTitle()`, `theme`, `applyTheme()`.
  - Type with `Input.insertText` plus an Enter `Input.dispatchKeyEvent`.
  - Enable `Emulation.setFocusEmulationEnabled` first, since the window isn't focused.
  - `Page.captureScreenshot` shows the vibrancy sidebar as transparent.
- **Main process** (`--inspect=N`): e.g. `process.mainModule.require('electron').Menu.getApplicationMenu().getMenuItemById('theme:dracula').click()`.
- **Packaged app:** `open -g -n dist/.../Folio.app --args --remote-debugging-port=N` launches it in the background.
