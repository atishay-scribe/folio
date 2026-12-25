// Run with node scripts/test-preview.js. Exercise the real xterm mouse handling,
// IPC, custom protocol and sandbox without starting a user's login shell.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');

async function run() {
  const { app, BrowserWindow, ipcMain } = require('electron');
  app.dock.hide();
  BrowserWindow.prototype.show = () => {};
  const writes = [];
  ipcMain.on('pty:write', (_event, _id, data) => writes.push(data));
  require('node-pty').spawn = () => ({
    pid: process.pid, onData() {}, onExit() {}, resize() {}, write() {}, kill() {},
  });

  const root = app.getPath('userData');
  const page = path.join(root, 'report', 'My report.HTML');
  fs.mkdirSync(path.dirname(page));
  fs.writeFileSync(page, '<title>Report</title><button>Test</button><script src="app.js"></script>');
  fs.writeFileSync(
    path.join(root, 'report/app.js'),
    "document.querySelector('button').onclick = () => document.title = 'Clicked'",
  );
  const url = pathToFileURL(page).href.replace('file://', 'file://' + os.hostname().toLowerCase());
  const created = once(app, 'browser-window-created');
  require('../src/main');
  const [, win] = await created;
  const wc = win.webContents;
  await once(wc, 'did-finish-load');
  const evaluate = (code) => wc.executeJavaScript(code);
  // Session restoration creates the first tab asynchronously after page load.
  await evaluate(`(async () => {
    while (!active) await new Promise(requestAnimationFrame);
    await active.ready;
  })()`);
  const cols = await evaluate('active.term.cols');
  // Codex enables mouse reporting and links the label with a host-qualified file URL.
  const data = '\x1b[?1003h\x1b[?1006h\x1b]8;;' + url + '\x07Walkthrough\x1b]8;;\x07';
  await evaluate(`new Promise(done => active.term.write(${JSON.stringify(data)}, done))`);
  const point = await evaluate(`(() => {
    const rect = active.host.querySelector('.xterm-screen').getBoundingClientRect();
    return { x: rect.left + 12, y: rect.top + 5 };
  })()`);
  wc.debugger.attach('1.3');
  const mouse = (type, modifiers = 0) =>
    wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1, modifiers });
  await mouse('mouseMoved');
  const narrowed = once(ipcMain, 'pty:resize');
  const loaded = once(wc, 'did-frame-finish-load');
  await mouse('mousePressed');
  await mouse('mouseReleased');
  await loaded;
  assert.ok(!writes.some((data) => data.startsWith('\x1b[<0;')), 'click was also sent to the TUI');
  const [frame] = wc.mainFrame.frames;
  assert.equal(await frame.executeJavaScript('document.title'), 'Report');
  assert.equal(await frame.executeJavaScript('typeof window.folio'), 'undefined');
  assert.equal(await frame.executeJavaScript('window.origin'), 'null');
  assert.equal(await frame.executeJavaScript("document.querySelector('button').click(); document.title"), 'Clicked');
  await narrowed;
  assert.ok(await evaluate('active.term.cols') < cols);
  const restored = once(ipcMain, 'pty:resize');
  const closed = once(ipcMain, 'preview:close');
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  await closed;
  assert.equal(await evaluate('!!active.preview'), false);
  await restored;
  assert.equal(await evaluate('active.term.cols'), cols);

  await mouse('mouseMoved');
  await mouse('mousePressed', 4); // Command
  await mouse('mouseReleased', 4);
  assert.equal(await evaluate('!!active.preview'), false);
  assert.ok(writes.some((data) => data.startsWith('\x1b[<0;')), 'Command-click did not reach the TUI');

  const { createPreview, previewResponse } = require('../src/preview');
  assert.equal(createPreview('file://other.invalid/tmp/report.html'), null);
  assert.equal(createPreview('file:///tmp/notes.txt'), null);
  fs.writeFileSync(path.join(root, 'outside.js'), 'outside');
  fs.writeFileSync(path.join(root, 'report/other.html'), 'other');
  fs.symlinkSync('../outside.js', path.join(root, 'report/link.js'));
  const preview = createPreview(url);
  for (const asset of ['link.js', '..%2Foutside.js', 'other.html']) {
    assert.equal((await previewResponse(preview, new URL(asset, preview.url))).status, 404);
  }

  console.log('HTML preview passed');
}

if (process.versions.electron) {
  const { app } = require('electron');
  run().then(() => app.exit(0), (error) => {
    console.error(error);
    app.exit(1);
  });
} else {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-preview-test-'));
  try {
    const args = [__filename, `--user-data-dir=${profile}`, '--disable-backgrounding-occluded-windows'];
    const result = spawnSync(require('electron'), args, { stdio: 'inherit', timeout: 20000 });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
