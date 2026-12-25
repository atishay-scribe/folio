# Folio

A macOS terminal that puts its tabs in a sidebar on the left. Everything else
works like a regular terminal: your login shell, 256 colors and truecolor,
copy and paste, find, clickable links, and the usual ⌘ shortcuts.

Built with Electron, [xterm.js](https://xtermjs.org) (WebGL renderer), and
[node-pty](https://github.com/microsoft/node-pty).

```sh
npm install
npm start          # dev mode: runs inside the stock Electron.app
npm run package    # builds dist/Folio-darwin-arm64/Folio.app
npm run dmg        # packages, then wraps it in dist/Folio-<version>-arm64.dmg
```

`npm start` is for development. macOS takes the Dock and menu bar name from
the app bundle, so in dev mode those say "Electron". For everyday use, run the
packaged `Folio.app` (drag it to /Applications if you like).

### Installing on another Mac

Copy the `.dmg` over, open it, and drag Folio to Applications. The build is for
Apple Silicon only.

Folio is ad-hoc signed, not signed with an Apple Developer ID or notarized, so
the first launch on another Mac is blocked with "Apple could not verify
'Folio'…". Click **Done**, not Move to Trash. Then either:

- open **System Settings → Privacy & Security**, scroll down, and click **Open Anyway** next to Folio; or
- run `xattr -dr com.apple.quarantine /Applications/Folio.app` in Terminal.

That's needed once per Mac. Removing the prompt entirely takes a paid Apple
Developer account to sign and notarize the app.

## Tabs

- Each tab shows the running command (or the directory name when idle) with its working directory underneath.
- New tabs open in the current tab's directory.
- Drag tabs to reorder them. Double-click a title to rename it. Right-click for more options.
- A blue dot means Claude Code finished its turn (or is waiting for your permission) in a background tab. An orange dot means a tab rang the bell.
- Drop files, such as a screenshot, on the terminal to paste their paths. Claude Code and Codex attach a pasted image path as an image.
- Drag the sidebar edge to resize it. Press ⌃⌘S to hide it.

## HTML previews

Click a local `.html` or `.htm` link in a Codex reply to render the page beside
the terminal. **⌘-click** passes the click to Codex for its source view. This
works with terminal hyperlinks (OSC 8), including links whose label is different
from the filename.

Drag the divider to resize the page. The toolbar can reload the file from disk,
expand it, or close it. **Esc** closes a focused preview. Each tab keeps its
own page, and narrow windows show the page over the terminal.

Previews run in a sandbox. Inline scripts and relative scripts, stylesheets,
fonts, and images inside the page's folder work. Remote resources are blocked.
Following a web link asks before opening your browser.

Run `node scripts/test-preview.js` to check HTML links, mouse handling,
terminal resizing, and preview isolation in a hidden Electron window.

## Themes

Choose one from **View → Theme**. The 14 built-in themes:

- **Dark:** Folio Dark, Ink, Catppuccin Mocha, Tokyo Night, Dracula, Nord, One Dark, Solarized Dark, Rosé Pine, GitHub Dark
- **Light:** Folio Light, Catppuccin Latte, Solarized Light, Rosé Pine Dawn

**Match System Appearance** (the default) switches between a light theme and a
dark theme as macOS does. You can change that pair under *Light Mode Theme* and
*Dark Mode Theme*. Picking a single theme turns matching off. The whole window
follows the theme, including the sidebar, header, find bar, and the menus and
dialogs. Folio Light and Folio Dark keep the translucent macOS sidebar.

Themes live in `src/themes.js`. Each theme defines its 16 ANSI colors plus a
background, foreground, cursor, and selection color, and the window colors are
derived from those.

## Shortcuts

| Keys | Action |
| --- | --- |
| ⌘T / ⌘W | New tab / close tab |
| ⌘N / ⇧⌘W | New window / close window |
| ⌘1 … ⌘9 | Jump to tab |
| ⇧⌘] / ⇧⌘[ or ⌃⇥ / ⌃⇧⇥ | Next / previous tab |
| ⌥⌘↑ / ⌥⌘↓ | Move tab up / down |
| ⇧⌘D | Duplicate tab |
| ⇧⌘R | Rename tab |
| ⌘F, ⌘G / ⇧⌘G | Find, next / previous match |
| ⌘K | Clear buffer |
| ⌘+ / ⌘- / ⌘0 | Font size |
| ⌘← / ⌘→ / ⌘⌫ | Start of line / end of line / delete line |
| ⌥← / ⌥→ | Move by word |

If a process is still running, Folio asks before closing its tab or window, or quitting.

## App icon

`assets/icon.svg` is the source: option 8a from the "Vertical Tabs Terminal"
design, laid out on the macOS icon grid. After editing it, run `npm run icon`
to regenerate `assets/icon.png` (used for the Dock in dev) and
`assets/icon.icns` (used by `npm run package`).

## Layout

- `src/main.js`: windows, menus, PTY sessions, and cwd/process lookup
- `src/preload.js`: the IPC bridge exposed to the page as `window.folio`
- `src/themes.js`: color themes, shared by the menu and the window
- `src/renderer/`: sidebar, terminals, and find bar
