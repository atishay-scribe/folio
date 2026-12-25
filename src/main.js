const { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, protocol, screen, shell } = require('electron');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const pty = require('node-pty');
const THEMES = require('./themes');
const { detectAgents, resumeCommand } = require('./agents');
const { createPreview, previewResponse } = require('./preview');

app.setName('Folio');
// Relative assets use standard URL resolution. Fonts and ES modules use CORS.
protocol.registerSchemesAsPrivileged([{ scheme: 'folio-preview', privileges: { standard: true, corsEnabled: true } }]);

const SHELL = process.env.SHELL || '/bin/zsh';
const SHELL_NAME = path.basename(SHELL);
const HOME = os.homedir();

const shQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const tildify = (p) => (p && (p === HOME || p.startsWith(HOME + '/')) ? '~' + p.slice(HOME.length) : p);

// Variables that only make sense for whatever launched us (npm, another
// terminal, an editor) and would confuse programs running inside our shells.
const ENV_DROP_PREFIXES = ['npm_', 'ELECTRON_', 'ITERM_', 'VSCODE_', 'CLAUDE', 'GHOSTTY_', 'KITTY_', 'WEZTERM_'];
const ENV_DROP_KEYS = [
  'INIT_CWD', 'PWD', 'OLDPWD', 'SHLVL', '_', 'TERM_SESSION_ID', 'LC_TERMINAL', 'LC_TERMINAL_VERSION',
  'TMUX', 'TMUX_PANE', 'STY', 'WINDOWID', 'TERMINFO', 'COLORFGBG',
];

function shellEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (ENV_DROP_KEYS.includes(key) || ENV_DROP_PREFIXES.some((p) => key.startsWith(p))) delete env[key];
  }
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'Folio';
  env.TERM_PROGRAM_VERSION = app.getVersion();
  if (!env.LANG) env.LANG = 'en_US.UTF-8';
  return env;
}

function isDir(p) {
  try {
    return !!p && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Current working directory of each pid, via lsof (macOS has no /proc).
function getCwds(pids) {
  return new Promise((resolve) => {
    if (!pids.length) return resolve({});
    execFile('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn'], (_err, stdout) => {
      // lsof exits non-zero if any pid is gone but still prints the rest.
      const cwds = {};
      let pid = null;
      for (const line of (stdout || '').split('\n')) {
        if (line[0] === 'p') pid = Number(line.slice(1));
        else if (line[0] === 'n' && pid) cwds[pid] = line.slice(1);
      }
      resolve(cwds);
    });
  });
}

// ---------------------------------------------------------------------------
// PTY sessions

// Keyed by "<webContents id>:<tab id>". The renderer picks the tab id, so it
// can route output before pty:create resolves, and a window can only ever
// reach its own sessions.
const sessions = new Map(); // key -> { key, id, pty, win, buffer, unacked, paused }
const sessionKey = (contents, id) => `${contents.id}:${id}`;
const ownedSession = (event, id) => sessions.get(sessionKey(event.sender, id));

// Flow control: stop reading from a shell while the renderer is this many
// characters behind (e.g. `cat` of a huge file), so output can't pile up
// faster than xterm parses it and ⌃C stays responsive.
const HIGH_WATERMARK = 100_000;
const LOW_WATERMARK = 5_000;

function flush(s) {
  if (!s.buffer) return;
  if (!s.win.isDestroyed()) s.win.webContents.send('pty:data', s.id, s.buffer);
  s.buffer = '';
}

async function createSession(event, { id, cols, rows, cwdFrom, cwd: restoreCwd, agent }) {
  const win = BrowserWindow.fromWebContents(event.sender);
  let cwd = isDir(restoreCwd) ? restoreCwd : HOME;
  const parent = ownedSession(event, cwdFrom);
  if (parent) {
    const inherited = (await getCwds([parent.pty.pid]))[parent.pty.pid];
    if (isDir(inherited)) cwd = inherited;
  }
  // The window may have closed while lsof ran; a shell spawned now would never be killed.
  if (win.isDestroyed()) return;

  // A restored tab whose agent was mid-conversation runs its resume command
  // first, then becomes a normal login shell once the agent exits.
  const resume = resumeCommand(agent);
  const args = resume ? ['-l', '-i', '-c', `${resume}; exec ${shQuote(SHELL)} -l`] : ['-l'];
  const p = pty.spawn(SHELL, args, { name: 'xterm-256color', cols, rows, cwd, env: shellEnv() });
  const s = { key: sessionKey(event.sender, id), id, pty: p, win, buffer: '', unacked: 0, paused: false, exited: false };
  if (resume) Object.assign(s, { restoredAgent: agent, restoredAt: Date.now() });
  sessions.set(s.key, s);

  p.onData((data) => {
    // Coalesce bursts into one IPC message per event-loop turn.
    if (!s.buffer) setImmediate(() => flush(s));
    s.buffer += data;
    s.unacked += data.length;
    if (!s.paused && s.unacked > HIGH_WATERMARK) {
      s.paused = true;
      p.pause();
    }
  });
  p.onExit(({ exitCode }) => {
    s.exited = true;
    flush(s);
    sessions.delete(s.key);
    if (!win.isDestroyed()) win.webContents.send('pty:exit', id, exitCode);
  });
}

// SIGHUP first, like closing a Terminal.app window. A shell that ignores it
// gets SIGKILL, so it can't keep its pty allocated until Folio quits.
const KILL_GRACE_MS = 3000;

function killSession(s) {
  sessions.delete(s.key);
  try {
    s.pty.kill('SIGHUP');
  } catch {
    return; // already gone
  }
  setTimeout(() => {
    if (s.exited) return;
    try {
      s.pty.kill('SIGKILL');
    } catch {
      // exited in the meantime
    }
  }, KILL_GRACE_MS).unref();
}

// True when something other than the shell itself is in the foreground.
function isBusy(s) {
  const name = s.pty.process;
  return !!name && name.replace(/^-/, '') !== SHELL_NAME;
}

// node-pty reports the real binary's name, after symlinks. Claude Code's native
// install is ~/.local/bin/claude -> ~/.local/share/claude/versions/<version>,
// so it shows up as e.g. "2.1.339".
const processName = (s) => (/^\d+(\.\d+)+$/.test(s.pty.process) ? 'claude' : s.pty.process);

// Foreground program names, e.g. ["vim", "npm"].
const runningProcesses = (list) => list.filter(isBusy).map(processName);

function sessionsOf(win) {
  return [...sessions.values()].filter((s) => s.win === win);
}

const CONFIRM_TEXT = {
  tab: ['Do you want to terminate running processes in this tab?', 'Closing this tab', 'Terminate'],
  tabs: ['Do you want to terminate running processes in these tabs?', 'Closing these tabs', 'Terminate'],
  window: ['Do you want to terminate running processes in this window?', 'Closing this window', 'Terminate'],
  app: ['Do you want to quit Folio?', 'Quitting', 'Quit'],
};

// Asks before killing running programs. Resolves true when it's fine to go ahead.
async function confirmTerminate(win, procs, what) {
  if (!procs.length) return true;
  const [message, doing, button] = CONFIRM_TEXT[what];
  const opts = {
    type: 'warning',
    message,
    detail: `${doing} will terminate: ${[...new Set(procs)].join(', ')}.`,
    buttons: [button, 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  };
  const { response } = await (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts));
  return response === 0;
}

ipcMain.handle('pty:create', (event, opts) => createSession(event, opts));

ipcMain.on('pty:write', (event, id, data) => {
  ownedSession(event, id)?.pty.write(data);
});

ipcMain.on('pty:ack', (event, id, chars) => {
  const s = ownedSession(event, id);
  if (!s) return;
  s.unacked = Math.max(0, s.unacked - chars);
  if (s.paused && s.unacked < LOW_WATERMARK) {
    s.paused = false;
    s.pty.resume();
  }
});

ipcMain.on('pty:resize', (event, id, cols, rows) => {
  const s = ownedSession(event, id);
  if (s && cols > 0 && rows > 0) {
    try {
      s.pty.resize(cols, rows);
    } catch {
      // pty closed between the resize and now
    }
  }
});

// Closes tabs after one confirmation covering all of their running programs.
// Resolves false if the user cancelled (or a confirmation is already showing).
const confirmingWindows = new WeakSet();
ipcMain.handle('pty:close', async (event, ids) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (confirmingWindows.has(win)) return false;
  const list = ids.map((id) => ownedSession(event, id)).filter(Boolean);
  confirmingWindows.add(win);
  try {
    if (!(await confirmTerminate(win, runningProcesses(list), ids.length > 1 ? 'tabs' : 'tab'))) return false;
  } finally {
    confirmingWindows.delete(win);
  }
  list.forEach(killSession);
  return true;
});

// Foreground process for each tab, plus its cwd when asked (lsof is the
// expensive part, so the renderer requests it only when it may have changed).
ipcMain.handle('pty:info', async (event, ids, withCwd) => {
  const owned = ids.map((id) => ownedSession(event, id)).filter(Boolean);
  const cwds = withCwd ? await getCwds(owned.map((s) => s.pty.pid)) : {};
  return owned.map((s) => ({
    id: s.id,
    process: processName(s),
    isShell: !isBusy(s),
    cwd: tildify(cwds[s.pty.pid]) || null,
  }));
});

// Only the terminal frame can authorize a preview. Replacing it or removing
// the PTY session also revokes the old URL and its relative assets.
ipcMain.handle('preview:open', (event, id, uri) => {
  const session = ownedSession(event, id);
  if (!session || event.senderFrame !== event.sender.mainFrame) return null;
  const preview = createPreview(uri);
  if (!preview) return null;
  session.preview = preview;
  return { url: preview.url, name: preview.name, path: preview.filename };
});

ipcMain.on('preview:close', (event, id) => {
  const session = ownedSession(event, id);
  if (session && event.senderFrame === event.sender.mainFrame) session.preview = null;
});

// Web links open in the default browser, never in an Electron window.
function openExternal(url) {
  if (/^(https?|mailto|ftp):/i.test(url)) shell.openExternal(url);
}

ipcMain.on('open-external', (_event, url) => openExternal(url));

ipcMain.on('window:close', (event) => {
  BrowserWindow.fromWebContents(event.sender)?.close();
});

ipcMain.on('bell', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isFocused()) app.dock?.bounce('informational');
});

ipcMain.on('context-menu', (event, kind, tabId) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const send = (action) => () => win.webContents.send('menu', action, tabId);
  const template =
    kind === 'tab'
      ? [
          { label: 'Rename Tab…', click: send('renameTab') },
          { label: 'Duplicate Tab', click: send('duplicateTab') },
          { type: 'separator' },
          { label: 'Close Tab', click: send('closeTab') },
          { label: 'Close Other Tabs', click: send('closeOtherTabs') },
        ]
      : [
          { role: 'copy' },
          { role: 'paste' },
          { label: 'Select All', click: send('selectAll') },
          { type: 'separator' },
          { label: 'Clear Buffer', click: send('clear') },
          { type: 'separator' },
          { label: 'New Tab', click: send('newTab') },
          { label: 'Close Tab', click: send('closeTab') },
        ];
  Menu.buildFromTemplate(template).popup({ window: win });
});

// ---------------------------------------------------------------------------
// Restoring windows and tabs after a restart
//
// Each renderer keeps main up to date with its layout (tab order, names,
// active tab, and whatever else it wants back). On quit, main adds each tab's
// directory and the agent conversation running in it, and writes it all to
// userData/session.json. On launch, each saved window reopens and its tabs
// resume their conversations. Windows closed before quitting aren't saved,
// like Terminal.app.

const layouts = new Map(); // BrowserWindow -> latest layout from its renderer
const pendingRestores = new Map(); // webContents id -> saved window, until its renderer takes it

const sessionPath = () => path.join(app.getPath('userData'), 'session.json');

ipcMain.on('session:layout', (event, layout) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isDestroyed() && layout && Array.isArray(layout.tabs)) layouts.set(win, layout);
});

ipcMain.handle('session:take-restore', (event) => {
  const saved = pendingRestores.get(event.sender.id) || null;
  pendingRestores.delete(event.sender.id);
  return saved;
});

// A freshly restored agent may not have started yet; keep what it was resuming.
const RESTORE_GRACE_MS = 15_000;

async function saveSession() {
  const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && layouts.has(w));
  const live = [...sessions.values()];
  const pids = live.map((s) => s.pty.pid);
  const [cwds, agents] = await Promise.all([getCwds(pids), detectAgents(pids)]);
  const focused = BrowserWindow.getFocusedWindow();
  const windows = wins.map((win) => {
    const layout = layouts.get(win);
    const tabs = layout.tabs.map(({ id, ...tab }) => {
      const s = sessions.get(`${win.webContents.id}:${id}`);
      if (!s) return tab;
      let agent = agents.get(s.pty.pid) || null;
      if (!agent && s.restoredAgent && Date.now() - s.restoredAt < RESTORE_GRACE_MS) agent = s.restoredAgent;
      return { ...tab, cwd: cwds[s.pty.pid] || null, agent };
    });
    return { ...layout, tabs, bounds: win.getNormalBounds(), focused: win === focused };
  });
  try {
    fs.writeFileSync(sessionPath(), JSON.stringify({ version: 1, windows }, null, 2));
  } catch {
    // not fatal; the next launch just opens a fresh window
  }
}

// Resolves after saveSession, or after `ms` if lsof/ps hang, so quitting never stalls.
function saveSessionWithin(ms) {
  return Promise.race([saveSession().catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
}

// Reopens the windows saved at last quit. Returns false if there were none.
function restoreSession() {
  const saved = readSavedSession();
  if (!saved.length) return false;
  let front = null;
  for (const w of saved) {
    const win = createWindow({ bounds: w.bounds });
    pendingRestores.set(win.webContents.id, w);
    if (w.focused) front = win;
  }
  front?.once('ready-to-show', () => front.focus());
  return true;
}

function readSavedSession() {
  try {
    const { windows } = JSON.parse(fs.readFileSync(sessionPath(), 'utf8'));
    return Array.isArray(windows) ? windows.filter((w) => Array.isArray(w?.tabs) && w.tabs.length) : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Themes

// Either one fixed theme, or a light/dark pair that follows macOS appearance.
const settings = {
  themeMode: 'system', // 'system' | 'fixed'
  theme: THEMES.defaults.dark,
  systemLight: THEMES.defaults.light,
  systemDark: THEMES.defaults.dark,
};

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    if (saved.themeMode === 'system' || saved.themeMode === 'fixed') settings.themeMode = saved.themeMode;
    for (const key of ['theme', 'systemLight', 'systemDark']) {
      if (THEMES.byId[saved[key]]) settings[key] = saved[key];
    }
  } catch {
    // first launch or unreadable file: keep defaults
  }
}

function saveSettings() {
  try {
    fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
  } catch {
    // not fatal; the choice just won't survive a restart
  }
}

function currentThemeId() {
  if (settings.themeMode === 'fixed') return settings.theme;
  return nativeTheme.shouldUseDarkColors ? settings.systemDark : settings.systemLight;
}

// Native menus, dialogs, and the sidebar material follow the theme's kind.
function updateThemeSource() {
  nativeTheme.themeSource = settings.themeMode === 'fixed' ? THEMES.byId[settings.theme].kind : 'system';
}

let lastBroadcastTheme = null;
function broadcastTheme() {
  const id = currentThemeId();
  if (id === lastBroadcastTheme) return;
  lastBroadcastTheme = id;
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send('theme', id);
}

function setTheme(changes) {
  Object.assign(settings, changes);
  saveSettings();
  updateThemeSource();
  broadcastTheme();
  Menu.setApplicationMenu(buildMenu());
}

function themeMenu() {
  const fixed = settings.themeMode === 'fixed';
  const dark = THEMES.themes.filter((t) => t.kind === 'dark');
  const light = THEMES.themes.filter((t) => t.kind === 'light');
  const check = (id, label, checked, changes) => ({
    id,
    label,
    type: 'checkbox',
    checked,
    click: () => setTheme(changes),
  });
  const pairMenu = (list, key) =>
    list.map((t) => check(`${key}:${t.id}`, t.name, settings[key] === t.id, { themeMode: 'system', [key]: t.id }));
  const fixedItem = (t) => check(`theme:${t.id}`, t.name, fixed && settings.theme === t.id, { themeMode: 'fixed', theme: t.id });

  return [
    check('theme:system', 'Match System Appearance', !fixed, { themeMode: 'system' }),
    { label: 'Light Mode Theme', submenu: pairMenu(light, 'systemLight') },
    { label: 'Dark Mode Theme', submenu: pairMenu(dark, 'systemDark') },
    { type: 'separator' },
    { label: 'Dark', enabled: false },
    ...dark.map(fixedItem),
    { type: 'separator' },
    { label: 'Light', enabled: false },
    ...light.map(fixedItem),
  ];
}

// ---------------------------------------------------------------------------
// Windows

let quitting = false;

function createWindow({ bounds } = {}) {
  const opts = {
    width: 1040,
    height: 660,
    minWidth: 480,
    minHeight: 260,
    title: 'Folio',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 13 },
    vibrancy: 'sidebar',
    visualEffectState: 'followWindow',
    backgroundColor: '#00000000',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
  // Cascade new windows like Terminal does.
  const anchor = BrowserWindow.getFocusedWindow();
  if (bounds && validBounds(bounds)) {
    Object.assign(opts, bounds);
  } else if (anchor) {
    const [x, y] = anchor.getPosition();
    Object.assign(opts, { x: x + 24, y: y + 24 });
    [opts.width, opts.height] = anchor.getSize();
  }

  const win = new BrowserWindow(opts);
  // The theme rides along in the URL so the first paint is already themed.
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), {
    query: { theme: currentThemeId(), hostname: os.hostname().toLowerCase() },
  });
  win.once('ready-to-show', () => win.show());
  // Keep drops and links from navigating the terminal or replacing a preview.
  // In-page anchors don't trigger this event. Other navigations could be
  // script-driven, so require a user decision before launching a browser.
  let askingToOpen = false;
  win.webContents.on('will-frame-navigate', async (event) => {
    if (!event.isMainFrame && event.initiator === win.webContents.mainFrame && event.url.startsWith('folio-preview:')) return;
    event.preventDefault();
    if (askingToOpen || !event.initiator?.url.startsWith('folio-preview:') || !/^https?:\/\//i.test(event.url)) return;
    askingToOpen = true;
    try {
      const { response } = await dialog.showMessageBox(win, {
        message: 'Open this link in your browser?',
        detail: event.url,
        buttons: ['Open', 'Cancel'],
        cancelId: 1,
      });
      if (response === 0) openExternal(event.url);
    } finally {
      askingToOpen = false;
    }
  });
  // Escape in a sandboxed iframe doesn't bubble to the terminal's document.
  win.webContents.on('before-input-event', (event, input) => {
    const contents = win.webContents;
    if (input.type === 'keyDown' && input.key === 'Escape' && contents.focusedFrame?.parent) {
      event.preventDefault();
      contents.send('menu', 'closePreview');
    }
  });
  // A window.open() would get a BrowserWindow with our preload, i.e. a remote page with shell access.
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });

  let confirmed = false;
  win.on('close', (event) => {
    if (confirmed || quitting) return;
    const procs = runningProcesses(sessionsOf(win));
    if (!procs.length) return;
    event.preventDefault();
    confirmTerminate(win, procs, 'window').then((ok) => {
      if (ok) {
        confirmed = true;
        win.close();
      }
    });
  });
  win.on('closed', () => {
    layouts.delete(win);
    sessionsOf(win).forEach(killSession);
  });
  win.webContents.on('render-process-gone', () => sessionsOf(win).forEach(killSession));
  return win;
}

// Saved bounds still on a connected display (a monitor may have gone away).
function validBounds(b) {
  if (![b.x, b.y, b.width, b.height].every(Number.isFinite)) return false;
  return screen.getAllDisplays().some(({ workArea: a }) => {
    const w = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x);
    const h = Math.min(b.y + b.height, a.y + a.height) - Math.max(b.y, a.y);
    return w >= 100 && h >= 50;
  });
}

function sendToFocused(action) {
  return () => {
    const win = BrowserWindow.getFocusedWindow();
    if (win) win.webContents.send('menu', action);
    else if (action === 'newTab') createWindow();
  };
}

function buildMenu() {
  const item = (label, accelerator, action, extra = {}) => ({
    label,
    accelerator,
    click: sendToFocused(action),
    ...extra,
  });
  const hidden = (accelerator, action) => item(action, accelerator, action, { visible: false });

  const tabNumbers = Array.from({ length: 9 }, (_, i) => hidden(`Cmd+${i + 1}`, `selectTab:${i}`));

  return Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Shell',
      submenu: [
        { label: 'New Window', accelerator: 'Cmd+N', click: () => createWindow() },
        item('New Tab', 'Cmd+T', 'newTab'),
        item('Duplicate Tab', 'Cmd+Shift+D', 'duplicateTab'),
        { type: 'separator' },
        item('Rename Tab…', 'Cmd+Shift+R', 'renameTab'),
        { type: 'separator' },
        item('Close Tab', 'Cmd+W', 'closeTab'),
        { label: 'Close Window', accelerator: 'Cmd+Shift+W', role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'copy' },
        { role: 'paste' },
        item('Select All', 'Cmd+A', 'selectAll'),
        { type: 'separator' },
        item('Find…', 'Cmd+F', 'find'),
        item('Find Next', 'Cmd+G', 'findNext'),
        item('Find Previous', 'Cmd+Shift+G', 'findPrevious'),
        { type: 'separator' },
        item('Clear Buffer', 'Cmd+K', 'clear'),
      ],
    },
    {
      label: 'View',
      submenu: [
        item('Toggle Sidebar', 'Ctrl+Cmd+S', 'toggleSidebar'),
        { label: 'Theme', submenu: themeMenu() },
        { type: 'separator' },
        item('Bigger', 'Cmd+=', 'fontBigger'),
        hidden('Cmd+Plus', 'fontBigger'),
        item('Smaller', 'Cmd+-', 'fontSmaller'),
        item('Default Font Size', 'Cmd+0', 'fontReset'),
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        item('Show Previous Tab', 'Cmd+Shift+[', 'prevTab'),
        item('Show Next Tab', 'Cmd+Shift+]', 'nextTab'),
        hidden('Ctrl+Shift+Tab', 'prevTab'),
        hidden('Ctrl+Tab', 'nextTab'),
        hidden('Cmd+Alt+Left', 'prevTab'),
        hidden('Cmd+Alt+Right', 'nextTab'),
        item('Move Tab Up', 'Cmd+Alt+Up', 'moveTabUp'),
        item('Move Tab Down', 'Cmd+Alt+Down', 'moveTabDown'),
        ...tabNumbers,
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ]);
}

app.whenReady().then(() => {
  protocol.handle('folio-preview', (request) => {
    const url = new URL(request.url);
    for (const session of sessions.values()) {
      if (session.preview?.id === url.hostname) return previewResponse(session.preview, url);
    }
    return new Response(null, { status: 404 });
  });
  // Packaged builds get the icon from the bundle (assets/icon.icns); in dev
  // the Dock would otherwise show Electron's.
  if (!app.isPackaged) app.dock?.setIcon(path.join(__dirname, '..', 'assets', 'icon.png'));
  app.setAboutPanelOptions({ applicationName: 'Folio', applicationVersion: app.getVersion() });
  loadSettings();
  updateThemeSource();
  lastBroadcastTheme = currentThemeId();
  // Fires when macOS switches light/dark (and when themeSource changes).
  nativeTheme.on('updated', broadcastTheme);
  Menu.setApplicationMenu(buildMenu());
  app.dock?.setMenu(Menu.buildFromTemplate([{ label: 'New Window', click: () => createWindow() }]));
  if (!restoreSession()) createWindow();
  // Also save now and then, so a crash or power loss still has recent tabs to bring back.
  setInterval(() => {
    if (!quitting && !quitStarted) saveSession().catch(() => {});
  }, 60_000).unref();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// One confirmation for the whole app instead of one per window. Then, while
// every shell is still alive to be looked at, save the session for next launch.
let quitStarted = false;
app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  if (quitStarted) return; // ⌘Q again while confirming or saving
  quitStarted = true;
  const procs = runningProcesses([...sessions.values()]);
  confirmTerminate(null, procs, 'app')
    .then(async (ok) => {
      if (!ok) return;
      await saveSessionWithin(4000);
      quitting = true;
      app.quit();
    })
    .finally(() => {
      quitStarted = false;
    });
});

// Like Terminal.app, stay running with no windows; Cmd+N or the dock reopens.
app.on('window-all-closed', () => {});

app.on('will-quit', () => {
  for (const s of sessions.values()) killSession(s);
});
