/* global Terminal, FitAddon, SearchAddon, Unicode11Addon, WebLinksAddon, WebglAddon, FOLIO_THEMES */
const api = window.folio;

const DEFAULT_FONT_SIZE = 13;
const FONT_FAMILY = '"SF Mono", Menlo, Monaco, monospace';
const SIDEBAR_MIN = 150;
const SIDEBAR_MAX = 420;

const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // storage unavailable; settings just won't persist
    }
  },
};

const $ = (sel) => document.querySelector(sel);
const el = {
  main: $('#main'),
  tabs: $('#tabs'),
  newTab: $('#new-tab'),
  resizer: $('#resizer'),
  terminals: $('#terminals'),
  headerTitle: $('#header-title'),
  sizeHint: $('#size-hint'),
  find: $('#find'),
  findInput: $('#find-input'),
  findCount: $('#find-count'),
  findPrev: $('#find-prev'),
  findNext: $('#find-next'),
  findClose: $('#find-close'),
};

const setText = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};

const params = new URLSearchParams(location.search);
const localHost = params.get('hostname');
// Chosen in the main process: arrives in the page URL, then as 'theme' events.
let theme = FOLIO_THEMES.byId[params.get('theme')] || FOLIO_THEMES.byId[FOLIO_THEMES.defaults.dark];

const tabs = []; // in sidebar order
const byId = new Map(); // tab id (also its PTY session id in main) -> tab
let active = null;
let nextId = 1;
let fontSize = store.get('fontSize', DEFAULT_FONT_SIZE);

// ---------------------------------------------------------------------------
// Tabs

function displayTitle(tab) {
  if (tab.customName) return tab.customName;
  if (tab.oscTitle) return tab.oscTitle;
  if (!tab.isShell && tab.process) return tab.process;
  if (tab.cwd) return tab.cwd === '~' || tab.cwd === '/' ? tab.cwd : tab.cwd.split('/').pop();
  return tab.process || 'Shell';
}

function subtitle(tab) {
  return tab.exitCode !== null ? `exited (${tab.exitCode})` : tab.cwd || '';
}

// `restore` comes from the saved session: { cwd, customName, agent }.
function createTab({ cwdFrom, index = tabs.length, restore = null } = {}) {
  const host = document.createElement('div');
  host.className = 'term';
  el.terminals.append(host);

  const term = new Terminal({
    fontFamily: FONT_FAMILY,
    fontSize,
    cursorBlink: true,
    scrollback: 10000,
    allowProposedApi: true,
    macOptionClickForcesSelection: true,
    drawBoldTextInBrightColors: true,
    theme: theme.terminal,
  });
  const fit = new FitAddon.FitAddon();
  const search = new SearchAddon.SearchAddon();
  const unicode = new Unicode11Addon.Unicode11Addon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(unicode);
  term.unicode.activeVersion = '11';

  const tab = {
    id: nextId++,
    term,
    fit,
    search,
    host,
    preview: null,
    item: null,
    els: null, // the sidebar item's title/subtitle/shortcut elements
    webgl: null, // WebglAddon; null = not loaded yet or context lost, false = unsupported
    ready: null, // settles once main has spawned the shell
    customName: restore?.customName || null,
    oscTitle: '',
    process: '',
    isShell: true,
    cwd: '',
    activity: false,
    bell: false,
    exitCode: null, // set when the shell exited but the tab stays open
    startedAt: Date.now(),
  };
  buildItem(tab);
  byId.set(tab.id, tab);
  placeTab(tab, index);

  activate(tab, { focus: false });
  term.open(host);
  attachLinks(tab);
  attachWebgl(tab);
  fit.fit();
  term.focus();

  term.onData((data) => {
    write(tab, data);
    if (data.includes('\r')) refreshInfoSoon();
  });
  term.onResize(({ cols, rows }) => api.resize(tab.id, cols, rows));
  term.onTitleChange((title) => {
    if (tab !== active && agentFinished(tab.oscTitle, title)) tab.activity = true;
    tab.oscTitle = title;
    render(tab);
  });
  term.onBell(() => {
    if (tab !== active || !document.hasFocus()) {
      tab.bell = true;
      render(tab);
    }
    api.bell();
  });
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || !e.metaKey) return true;
    // macOS text-editing conventions on top of the shell's emacs keys.
    const plain = !e.altKey && !e.ctrlKey && !e.shiftKey;
    const seq = plain && { ArrowLeft: '\x01', ArrowRight: '\x05', Backspace: '\x15' }[e.key];
    if (seq) {
      e.preventDefault();
      write(tab, seq);
    }
    return false; // every other ⌘ shortcut belongs to the app menu
  });
  search.onDidChangeResults(({ resultIndex, resultCount }) => {
    if (tab !== active) return;
    if (!resultCount) el.findCount.textContent = 'No results';
    else if (resultIndex < 0) el.findCount.textContent = `${resultCount} results`;
    else el.findCount.textContent = `${resultIndex + 1} of ${resultCount}`;
  });
  host.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    api.contextMenu('terminal', tab.id);
  });

  // Wait for the tab we inherit a directory from, in case its shell is still starting.
  tab.ready = Promise.resolve(byId.get(cwdFrom)?.ready)
    .then(() =>
      api.createPty({ id: tab.id, cols: term.cols, rows: term.rows, cwdFrom, cwd: restore?.cwd, agent: restore?.agent }),
    )
    .then(refreshInfoSoon, (err) => {
      // e.g. macOS is out of ptys (kern.tty.ptmx_max). Say so instead of showing a blank tab.
      const reason = String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      tab.exitCode = -1;
      term.write(`\x1b[31mCould not start a shell: ${reason}\x1b[0m\r\n`);
      render(tab);
    });
}

function write(tab, data) {
  if (tab.exitCode === null) api.write(tab.id, data);
}

function attachWebgl(tab) {
  try {
    const webgl = new WebglAddon.WebglAddon();
    // Chromium caps live WebGL contexts and drops the oldest, usually a hidden
    // tab's. That tab uses the DOM renderer until activate() reattaches.
    webgl.onContextLoss(() => {
      webgl.dispose();
      tab.webgl = null;
    });
    tab.term.loadAddon(webgl);
    tab.webgl = webgl;
  } catch {
    tab.webgl = false; // no WebGL here; the DOM renderer is fine
  }
}

function buildItem(tab) {
  const li = document.createElement('li');
  li.className = 'tab';
  li.draggable = true;
  li.innerHTML = `
    <span class="tab-status"></span>
    <div class="tab-text">
      <div class="tab-title"></div>
      <div class="tab-sub"></div>
    </div>
    <span class="tab-key"></span>
    <button class="tab-close" title="Close Tab (⌘W)" tabindex="-1">&#x2715;</button>`;
  tab.item = li;
  tab.els = {
    title: li.querySelector('.tab-title'),
    sub: li.querySelector('.tab-sub'),
    key: li.querySelector('.tab-key'),
  };

  li.addEventListener('mousedown', (e) => {
    if (e.button === 0 && !e.target.closest('.tab-close, input')) activate(tab, { focus: false });
  });
  li.addEventListener('click', (e) => {
    if (!e.target.closest('input')) focusTab(tab);
  });
  tab.els.title.addEventListener('dblclick', () => startRename(tab));
  li.querySelector('.tab-close').addEventListener('click', (e) => {
    e.stopPropagation();
    closeTabs([tab]);
  });
  li.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    api.contextMenu('tab', tab.id);
  });
  li.addEventListener('dragstart', (e) => {
    dragging = tab;
    li.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', '');
  });
  li.addEventListener('dragend', () => {
    li.classList.remove('dragging');
    dragging = null;
    if (active) focusTab(active);
  });
}

function render(tab) {
  const { item, els } = tab;
  const title = displayTitle(tab);
  setText(els.title, title);
  setText(els.sub, subtitle(tab));
  const i = tabs.indexOf(tab);
  setText(els.key, i < 9 ? `⌘${i + 1}` : '');
  const tooltip = [title, tab.cwd].filter(Boolean).join('\n');
  if (item.title !== tooltip) item.title = tooltip;
  item.classList.toggle('active', tab === active);
  item.classList.toggle('activity', tab.activity); // .bell's dot color wins in CSS
  item.classList.toggle('bell', tab.bell);
  item.classList.toggle('exited', tab.exitCode !== null);
  item.classList.toggle('busy', !tab.isShell && tab.exitCode === null);
  if (tab === active) renderHeader();
}

function renderAll() {
  tabs.forEach(render);
}

function renderHeader() {
  const title = active ? displayTitle(active) : '';
  setText(el.headerTitle, title);
  // macOS flickers in full screen when the native title changes on every
  // Codex or Claude spinner frame. Keep the animation inside Folio.
  const fromTerminal = active?.oscTitle && !active.customName;
  const windowTitle = (fromTerminal ? title.replace(AGENT_WORKING, '') : title) || 'Folio';
  if (document.title !== windowTitle) document.title = windowTitle;
}

function activate(tab, { focus = true } = {}) {
  if (!tab) return;
  const prev = active;
  if (prev && prev !== tab) {
    prev.host.classList.remove('active');
    if (prev.preview) prev.preview.hidden = true;
    if (!el.find.hidden) prev.search.clearDecorations();
  }
  active = tab;
  tab.host.classList.add('active');
  if (tab.preview) tab.preview.hidden = false;
  tab.activity = false;
  tab.bell = false;
  if (prev && prev !== tab) render(prev);
  render(tab);
  tab.item.scrollIntoView({ block: 'nearest' });
  if (tab.webgl === null && tab.term.element) attachWebgl(tab);
  fitActive();
  refreshSearch();
  if (focus) focusTab(tab);
  saveLayoutSoon();
}

function focusTab(tab) {
  // An expanded preview, or one in a narrow window, covers the terminal.
  if (tab.preview && !tab.preview.querySelector('.divider').offsetWidth) {
    tab.preview.querySelector('iframe').focus();
  } else {
    tab.term.focus();
  }
}

// Puts a tab at `index` in both the tabs array and the sidebar.
function placeTab(tab, index) {
  const from = tabs.indexOf(tab);
  if (from !== -1) tabs.splice(from, 1);
  index = Math.max(0, Math.min(index, tabs.length));
  tabs.splice(index, 0, tab);
  el.tabs.insertBefore(tab.item, tabs[index + 1]?.item ?? null);
  saveLayoutSoon();
}

function removeTab(tab) {
  const i = tabs.indexOf(tab);
  if (i === -1) return;
  tabs.splice(i, 1);
  byId.delete(tab.id);
  tab.term.dispose();
  tab.preview?.remove();
  tab.host.remove();
  tab.item.remove();
  saveLayoutSoon();
  if (!tabs.length) {
    api.closeWindow();
    return;
  }
  if (tab === active) {
    active = null;
    activate(tabs[Math.min(i, tabs.length - 1)]);
  }
  renderAll();
}

async function closeTabs(list) {
  list = list.filter(Boolean);
  if (!list.length) return;
  // A tab closed while its shell is starting still has a shell to stop.
  await Promise.allSettled(list.map((t) => t.ready));
  if (await api.closeTabs(list.map((t) => t.id))) list.forEach(removeTab);
}

function moveTab(tab, delta) {
  const to = tabs.indexOf(tab) + delta;
  if (to < 0 || to >= tabs.length) return;
  placeTab(tab, to);
  renderAll();
}

function cycleTab(delta) {
  if (!active || tabs.length < 2) return;
  const i = tabs.indexOf(active);
  activate(tabs[(i + delta + tabs.length) % tabs.length]);
}

function startRename(tab) {
  const titleEl = tab.els.title;
  if (tab.item.querySelector('.tab-rename')) return;
  const input = document.createElement('input');
  input.className = 'tab-rename';
  input.value = displayTitle(tab);
  input.spellcheck = false;
  titleEl.hidden = true;
  titleEl.after(input);
  tab.item.draggable = false;
  input.focus();
  input.select();

  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    if (commit) tab.customName = input.value.trim() || null;
    saveLayoutSoon();
    input.remove();
    titleEl.hidden = false;
    tab.item.draggable = true;
    render(tab);
    if (tab === active) focusTab(tab);
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

// ---------------------------------------------------------------------------
// Restoring tabs after a restart. Main keeps the latest layout of each window
// and, on quit, adds each tab's directory and any agent conversation running in
// it (Claude Code, Codex, Cursor, agy), so it can reopen them on next launch.

let layoutTimer = null;
function saveLayoutSoon() {
  clearTimeout(layoutTimer);
  layoutTimer = setTimeout(() => {
    api.saveLayout({
      active: tabs.indexOf(active),
      tabs: tabs.map((t) => ({ id: t.id, customName: t.customName })),
    });
  }, 200);
}

async function restoreOrCreate() {
  const saved = await api.takeRestore();
  if (!saved?.tabs?.length) return createTab();
  for (const restore of saved.tabs) createTab({ restore });
  activate(tabs[saved.active] || tabs[tabs.length - 1]);
}

// ---------------------------------------------------------------------------
// Terminal links and HTML previews

function isLocalHtml(uri) {
  if (!/^file:\/\//i.test(uri) || !URL.canParse(uri)) return false;
  const url = new URL(uri);
  return (!url.hostname || url.hostname === localHost) && /\.html?$/i.test(url.pathname);
}

function attachLinks(tab) {
  const { term } = tab;
  const isWeb = (uri) => /^https?:/i.test(uri);
  let hovered = null;
  let previewUri = null;

  // xterm detects links on the screen and reports presses to the PTY on its
  // parent. Stop the press between them so Codex doesn't open the link too.
  term.element.querySelector('.xterm-screen').addEventListener('mousedown', (e) => {
    previewUri = null;
    if (!hovered || e.button !== 0 || e.altKey) return;
    if (isWeb(hovered)) {
      if (term.modes.mouseTrackingMode === 'none') return;
    } else {
      // Leave Command-click on local HTML to Codex's source viewer.
      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
      previewUri = hovered;
    }
    e.stopPropagation();
    e.preventDefault();
  });

  const links = {
    allowNonHttpProtocols: true,
    hover(_event, uri) {
      hovered = isWeb(uri) || isLocalHtml(uri) ? uri : null;
    },
    leave() {
      hovered = null;
    },
    activate(e, uri) {
      if (e.button !== 0) return;
      if (isWeb(uri)) api.openExternal(uri);
      else if (previewUri === uri) openPreview(tab, uri);
    },
  };
  term.options.linkHandler = links;
  term.loadAddon(new WebLinksAddon.WebLinksAddon(links.activate, links));
}

async function openPreview(tab, uri) {
  const file = await api.openPreview(tab.id, uri);
  if (!file || !byId.has(tab.id)) return;
  if (!tab.preview) tab.preview = buildPreview(tab);
  const panel = tab.preview;
  const name = panel.querySelector('.preview-name');
  name.textContent = file.name;
  name.title = file.path;
  panel.querySelector('.preview-reload').onclick = () => openPreview(tab, uri);
  panel.querySelector('iframe').src = file.url;
  panel.hidden = tab !== active;
  if (!panel.isConnected) el.main.append(panel);
}

function buildPreview(tab) {
  const panel = $('#preview-template').content.firstElementChild.cloneNode(true);
  const frame = panel.querySelector('iframe');
  frame.addEventListener('load', () => {
    if (tab === active && tab.preview === panel) frame.focus();
  });
  panel.querySelector('.preview-close').addEventListener('click', () => closePreview(tab));
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePreview(tab);
  });
  const expand = panel.querySelector('.preview-expand');
  expand.addEventListener('click', () => {
    const expanded = panel.classList.toggle('expanded');
    expand.ariaPressed = String(expanded);
    expand.title = expand.ariaLabel = expanded ? 'Restore split view' : 'Expand preview';
    frame.focus();
  });
  panel.querySelector('.divider').addEventListener('mousedown', (e) => {
    const { right, width } = el.main.getBoundingClientRect();
    dragDivider(e, (x) => setPreviewWidth((right - x) / width), () => store.set('previewWidth', previewWidth));
  });
  return panel;
}

function closePreview(tab) {
  if (!tab.preview) return;
  tab.preview.remove();
  tab.preview = null;
  api.closePreview(tab.id);
  if (tab === active) tab.term.focus();
}

// ---------------------------------------------------------------------------
// Drag to reorder

let dragging = null;

el.tabs.addEventListener('dragover', (e) => {
  if (!dragging) return;
  e.preventDefault();
  const overItem = e.target.closest('.tab');
  const over = overItem && tabs.find((t) => t.item === overItem);
  if (!over || over === dragging) return;
  const r = overItem.getBoundingClientRect();
  const from = tabs.indexOf(dragging);
  let to = tabs.indexOf(over) + (e.clientY > r.top + r.height / 2 ? 1 : 0);
  if (from < to) to--; // index after the dragged tab is lifted out
  if (to !== from) {
    placeTab(dragging, to);
    renderAll();
  }
});
el.tabs.addEventListener('drop', (e) => e.preventDefault());

// ---------------------------------------------------------------------------
// Dropping files on the terminal pastes their paths, like Terminal.app. Claude
// Code and Codex attach an image when its path is pasted, so this is how a
// screenshot (from the corner thumbnail, Finder, or the Desktop) gets to them.

// Backslash-escapes what the shell would interpret. Only ASCII: screenshot
// names contain a narrow no-break space ("10.15.32 AM"), which shells don't split on.
const shellEscape = (path) => path.replace(/[ \t\\'"`$&*?;|<>(){}[\]!#~^]/g, '\\$&');
const hasFiles = (e) => e.dataTransfer?.types.includes('Files');

el.terminals.addEventListener('dragover', (e) => {
  if (!hasFiles(e) || !active) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  el.terminals.classList.add('drop-target');
});
el.terminals.addEventListener('dragleave', (e) => {
  if (!el.terminals.contains(e.relatedTarget)) el.terminals.classList.remove('drop-target');
});
el.terminals.addEventListener('drop', (e) => {
  el.terminals.classList.remove('drop-target');
  if (!hasFiles(e) || !active) return;
  e.preventDefault();
  const paths = [...e.dataTransfer.files].map(api.pathForFile).filter(Boolean);
  if (!paths.length) return;
  // paste() wraps it in bracketed-paste markers when the program asked for them.
  active.term.paste(paths.map(shellEscape).join(' ') + ' ');
  active.term.focus();
});

// ---------------------------------------------------------------------------
// PTY events

api.onData((id, data) => {
  const tab = byId.get(id);
  if (!tab) return;
  tab.term.write(data, () => {
    api.ack(id, data.length); // lets main resume a shell it paused for flow control
  });
});

// The activity dot marks a background tab where Claude Code finished its turn.
// Claude Code puts its state at the start of the window title: a spinner glyph
// while it works ("◐ Fix tests", "◑ Fix tests"; older versions used braille
// dots), then "✳ " once it's waiting for you, either done or asking permission.
const AGENT_WORKING = /^[⠀-⣿◐◑◒◓] /;
const AGENT_IDLE = '✳ ';

function agentFinished(prevTitle, title) {
  return AGENT_WORKING.test(prevTitle) && title.startsWith(AGENT_IDLE);
}

api.onExit((id, exitCode) => {
  const tab = byId.get(id);
  if (!tab) return;
  // A shell that dies right away is probably broken; keep the tab so the
  // error stays readable instead of the window vanishing.
  if (exitCode !== 0 && Date.now() - tab.startedAt < 1500) {
    tab.exitCode = exitCode;
    tab.term.write(`\r\n\x1b[2m[Process exited with code ${exitCode}]\x1b[0m\r\n`);
    render(tab);
    return;
  }
  removeTab(tab);
});

// Foreground process (cheap to read) is polled. The cwd needs lsof, so it's
// fetched only when it may have changed: shortly after Enter, for a new tab,
// and when a command finishes.
let infoTimer = null;
async function refreshInfo({ cwd = false } = {}) {
  const live = tabs.filter((t) => t.exitCode === null);
  if (!live.length) return;
  let commandFinished = false;
  for (const info of await api.info(live.map((t) => t.id), cwd)) {
    const tab = byId.get(info.id);
    if (!tab) continue;
    if (info.isShell && !tab.isShell) commandFinished = true;
    const next = { process: info.process, isShell: info.isShell, cwd: info.cwd || tab.cwd };
    if (next.process !== tab.process || next.isShell !== tab.isShell || next.cwd !== tab.cwd) {
      Object.assign(tab, next);
      render(tab);
    }
  }
  if (commandFinished && !cwd) refreshInfo({ cwd: true });
}
function refreshInfoSoon() {
  clearTimeout(infoTimer);
  infoTimer = setTimeout(() => refreshInfo({ cwd: true }), 300);
}
setInterval(() => document.visibilityState === 'visible' && refreshInfo(), 2500);

// ---------------------------------------------------------------------------
// Layout: fitting, sidebar width, sidebar toggle

let sizeHintTimer = null;
function fitActive({ hint = false } = {}) {
  if (!active) return;
  const { cols, rows } = active.term;
  active.fit.fit(); // no-op until the terminal is open and laid out
  if (hint && (cols !== active.term.cols || rows !== active.term.rows)) {
    el.sizeHint.textContent = `${active.term.cols} × ${active.term.rows}`;
    el.sizeHint.hidden = false;
    clearTimeout(sizeHintTimer);
    sizeHintTimer = setTimeout(() => (el.sizeHint.hidden = true), 900);
  }
}

// Refit when the terminal area changes size. Reflowing a long scrollback on
// every frame of a drag is slow, so big buffers wait for the resize to settle.
// The observer's first callback is the initial layout, which gets no size hint.
let fitTimer = null;
let initialLayout = true;
new ResizeObserver(() => {
  clearTimeout(fitTimer);
  const settle = active && active.term.buffer.active.length > 1000 ? 100 : 0;
  fitTimer = setTimeout(() => {
    fitActive({ hint: !initialLayout });
    initialLayout = false;
  }, settle);
}).observe(el.terminals);

let sidebarWidth = store.get('sidebarWidth', 220);
function setSidebarWidth(w) {
  sidebarWidth = Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w)));
  document.documentElement.style.setProperty('--sidebar-width', `${sidebarWidth}px`);
}
setSidebarWidth(sidebarWidth);

let previewWidth;
function setPreviewWidth(fraction) {
  previewWidth = Math.max(0.2, Math.min(0.8, fraction));
  el.main.style.setProperty('--preview-width', `${previewWidth * 100}cqw`);
}
setPreviewWidth(store.get('previewWidth', 0.46));

function dragDivider(e, resize, save) {
  e.preventDefault();
  document.body.classList.add('resizing');
  const move = (ev) => resize(ev.clientX);
  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    document.body.classList.remove('resizing');
    save();
    if (active) focusTab(active);
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

el.resizer.addEventListener('mousedown', (e) => {
  dragDivider(e, setSidebarWidth, () => store.set('sidebarWidth', sidebarWidth));
});

function toggleSidebar() {
  const hidden = document.body.classList.toggle('sidebar-hidden');
  store.set('sidebarHidden', hidden);
}
document.body.classList.toggle('sidebar-hidden', store.get('sidebarHidden', false));

// ---------------------------------------------------------------------------
// Font size and theme

function setFontSize(size) {
  fontSize = Math.min(36, Math.max(8, size));
  store.set('fontSize', fontSize);
  for (const tab of tabs) tab.term.options.fontSize = fontSize;
  fitActive({ hint: true });
}

// chrome() keys become CSS variables: sidebarBg -> --sidebar-bg.
const cssVar = (key) => '--' + key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());

function applyTheme(next) {
  theme = next;
  const root = document.documentElement.style;
  for (const [key, value] of Object.entries(FOLIO_THEMES.chrome(theme))) root.setProperty(cssVar(key), value);
  root.setProperty('--term-bg', theme.terminal.background);
  root.colorScheme = theme.kind;
  for (const tab of tabs) tab.term.options.theme = theme.terminal;
  refreshSearch();
}

applyTheme(theme);
api.onTheme((id) => FOLIO_THEMES.byId[id] && applyTheme(FOLIO_THEMES.byId[id]));

// ---------------------------------------------------------------------------
// Find

function openFind() {
  el.find.hidden = false;
  el.findInput.focus();
  el.findInput.select();
  refreshSearch();
}

function closeFind() {
  el.find.hidden = true;
  el.findCount.textContent = '';
  active?.search.clearDecorations();
  active?.term.clearSelection();
  active?.term.focus();
}

function runSearch(direction, incremental = false) {
  if (!active) return;
  const query = el.findInput.value;
  if (!query) {
    active.search.clearDecorations();
    el.findCount.textContent = '';
    return;
  }
  const opts = { decorations: FOLIO_THEMES.search(theme), incremental };
  if (direction === 'next') active.search.findNext(query, opts);
  else active.search.findPrevious(query, opts);
}

// Re-runs an open search, e.g. on a different tab or with new highlight colors.
function refreshSearch() {
  if (!el.find.hidden && el.findInput.value) runSearch('next');
}

el.findInput.addEventListener('input', () => runSearch('next', true));
el.findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    runSearch(e.shiftKey ? 'previous' : 'next');
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeFind();
  }
});
el.findPrev.addEventListener('click', () => runSearch('previous'));
el.findNext.addEventListener('click', () => runSearch('next'));
el.findClose.addEventListener('click', closeFind);

// ---------------------------------------------------------------------------
// Menu actions (app menu, context menus)

api.onMenu((action, tabId) => {
  const target = tabId != null ? byId.get(tabId) : active;
  const focusedInput = document.activeElement?.tagName === 'INPUT' ? document.activeElement : null;

  if (action.startsWith('selectTab:')) {
    activate(tabs[Number(action.split(':')[1])]);
    return;
  }
  switch (action) {
    case 'newTab':
      return createTab({ cwdFrom: active?.id });
    case 'duplicateTab':
      return target && createTab({ cwdFrom: target.id, index: tabs.indexOf(target) + 1 });
    case 'closeTab':
      if (tabId == null && target?.preview?.contains(document.activeElement)) return closePreview(target);
      return closeTabs([target]);
    case 'closePreview':
      return target && closePreview(target);
    case 'closeOtherTabs':
      return closeTabs(tabs.filter((t) => t !== target));
    case 'renameTab':
      return target && startRename(target);
    case 'selectAll':
      return focusedInput ? focusedInput.select() : active?.term.selectAll();
    case 'clear':
      return active?.term.clear();
    case 'find':
      return openFind();
    case 'findNext':
      return el.find.hidden ? openFind() : runSearch('next');
    case 'findPrevious':
      return el.find.hidden ? openFind() : runSearch('previous');
    case 'toggleSidebar':
      return toggleSidebar();
    case 'fontBigger':
      return setFontSize(fontSize + 1);
    case 'fontSmaller':
      return setFontSize(fontSize - 1);
    case 'fontReset':
      return setFontSize(DEFAULT_FONT_SIZE);
    case 'nextTab':
      return cycleTab(1);
    case 'prevTab':
      return cycleTab(-1);
    case 'moveTabUp':
      return active && moveTab(active, -1);
    case 'moveTabDown':
      return active && moveTab(active, 1);
  }
});

el.newTab.addEventListener('click', () => createTab({ cwdFrom: active?.id }));
el.tabs.addEventListener('dblclick', (e) => {
  if (e.target === el.tabs) createTab({ cwdFrom: active?.id });
});

window.addEventListener('focus', () => {
  if (active?.bell) {
    active.bell = false;
    render(active);
  }
});

restoreOrCreate();
