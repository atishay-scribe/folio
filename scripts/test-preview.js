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
  const { app, BrowserWindow, ipcMain, shell } = require('electron');
  app.dock.hide();
  BrowserWindow.prototype.show = () => {};
  const opened = [];
  shell.openExternal = async (uri) => { opened.push(uri); };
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
  const write = (data) => evaluate(`new Promise(done => active.term.write(${JSON.stringify(data)}, done))`);
  const hyperlink = (uri, label) => '\x1b]8;;' + uri + '\x07' + label + '\x1b]8;;\x07';
  await write('\x1b[?1003h\x1b[?1006h' + hyperlink(url, 'Walkthrough'));
  const { x, y, rowHeight } = await evaluate(`(() => {
    const rect = active.host.querySelector('.xterm-screen').getBoundingClientRect();
    return { x: rect.left + 12, y: rect.top + 5, rowHeight: rect.height / active.term.rows };
  })()`);
  wc.debugger.attach('1.3');
  const command = 4;
  const mouse = (type, row, modifiers) =>
    wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type, x, y: y + row * rowHeight, button: 'left', clickCount: 1, modifiers,
    });
  async function click(row, modifiers = 0) {
    await mouse('mouseMoved', row, modifiers);
    writes.length = 0;
    await mouse('mousePressed', row, modifiers);
    await mouse('mouseReleased', row, modifiers);
    await evaluate('api.info([])'); // Flush the click's IPC messages.
    return writes.filter((data) => data.startsWith('\x1b[<0;'));
  }

  const narrowed = once(ipcMain, 'pty:resize');
  const loaded = once(wc, 'did-frame-finish-load');
  assert.deepEqual(await click(0), [], 'preview click also reached the TUI');
  await loaded;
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

  assert.ok((await click(0, command)).length, 'Command-click did not reach the TUI');
  assert.equal(await evaluate('!!active.preview'), false);

  // Codex can open web links itself on mouse-down. Only Folio should see these clicks.
  const target = 'https://example.com/report';
  const plain = 'http://example.com/';
  await write(['', hyperlink(target, 'Report'), plain, hyperlink(target, target), 'Other text'].join('\r\n'));
  async function checkLink(row, expected, modifiers) {
    assert.deepEqual(await click(row, modifiers), [], 'web link click also reached the TUI');
    assert.deepEqual(opened.splice(0), [expected]);
  }
  await checkLink(1, target);
  await checkLink(1, target, command);
  await checkLink(2, plain);
  await checkLink(3, target); // Both link providers recognize the displayed URL.
  assert.ok((await click(4)).length, 'ordinary click did not reach the TUI');
  assert.deepEqual(opened, []);
  await write('\x1b[?1003l\x1b[?1006l'); // Normal shell with mouse reporting off.
  await checkLink(1, target);
  await checkLink(2, plain);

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

  console.log('Terminal links and HTML preview passed');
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
