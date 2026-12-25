// Run Folio's renderer in a hidden window with synthetic output and no shells.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Runs in the page alongside renderer.js. Buffer text stays correct even when
// the GPU is drawing the wrong glyphs, so compare the rendered first row too.
async function checkAtlas() {
  const header = 'Folio terminal test | ABCDEFGHIJKLMNOPQRSTUVWXYZ | abcdefghijklmnopqrstuvwxyz 0123456789';
  const write = (tab, data) => new Promise((done) => tab.term.write(data, done));

  function readHeader(tab) {
    const { term } = tab;
    const gl = [...tab.host.querySelectorAll('canvas')].map((c) => c.getContext('webgl2')).find(Boolean);
    if (!gl || gl.isContextLost()) throw new Error('WebGL2 required for the atlas test');
    return new Promise((resolve) => {
      // Read during the render event, before Chromium discards the drawing buffer.
      const sub = term.onRender(() => {
        sub.dispose();
        const width = gl.drawingBufferWidth;
        const height = Math.floor(gl.drawingBufferHeight / term.rows);
        const pixels = new Uint8Array(width * height * 4);
        gl.readPixels(0, gl.drawingBufferHeight - height, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        resolve(pixels);
      });
      term.refresh(0, 0);
    });
  }

  // Startup can wait for the saved session before opening the first tab.
  while (!active) await new Promise(requestAnimationFrame);
  const first = active;
  await write(first, '\x1b[?25l' + header);
  const baseline = await readHeader(first);
  if (!baseline.some((v, i) => i % 4 === 0 && v !== baseline[0])) throw new Error('Blank reference row');

  let merges = 0;
  let count = 0;
  async function checkHeader(tab) {
    const row = await readHeader(tab);
    if (tab.term.buffer.active.getLine(0).translateToString(true) !== header) throw new Error('Header text changed');
    // Allow small sampling differences as glyphs move into larger textures.
    if (row.length !== baseline.length || row.some((v, i) => Math.abs(v - baseline[i]) > 14)) {
      throw new Error(`Corrupted glyphs in tab ${tab.id} after atlas merge ${merges} (${count} characters)`);
    }
  }

  createTab();
  const second = active;
  await write(second, '\x1b[?25l' + header);
  await checkHeader(second);
  const atlas = first.webgl.textureAtlas;
  if (!atlas || atlas !== second.webgl.textureAtlas) throw new Error('Expected a shared WebGL atlas');

  first.webgl.onAddTextureAtlasCanvas((canvas) => {
    if (canvas.width > atlas.width) merges++;
  });
  activate(first);
  while (merges < 10 && count < 120000) {
    // Distinct foreground colors force new glyphs into the shared atlas.
    let data = '\x1b[5;1H';
    for (let row = 0; row < 15; row++) {
      for (let col = 0; col < 80; col++) {
        const rgb = (++count * 4270319) & 0xffffff;
        data += `\x1b[38;2;${rgb >> 16};${(rgb >> 8) & 255};${rgb & 255}m` + String.fromCharCode(33 + (count % 93));
      }
      data += '\x1b[0m\r\n';
    }
    const before = merges;
    await write(first, data);
    await checkHeader(first);
    if (merges === before) continue;
    activate(second);
    await checkHeader(second);
    activate(first);
  }
  if (merges < 10) throw new Error(`Only triggered ${merges} atlas merges`);
  return `WebGL passed in both tabs across ${merges} atlas merges (${count} characters)`;
}

async function run() {
  const { app, BrowserWindow, ipcMain } = require('electron');
  app.dock?.hide();
  ipcMain.handle('session:take-restore', () => null);
  ipcMain.handle('pty:create', () => {});
  ipcMain.handle('pty:info', () => []);
  await app.whenReady();
  const win = new BrowserWindow({
    show: false,
    width: 1024,
    height: 640,
    webPreferences: { preload: path.join(__dirname, '../src/preload.js'), backgroundThrottling: false },
  });
  await win.loadFile(path.join(__dirname, '../src/renderer/index.html'), { query: { theme: 'tokyo-night' } });
  console.log(await win.webContents.executeJavaScript(`(${checkAtlas})()`));
}

if (process.versions.electron) {
  const { app } = require('electron');
  run().then(() => app.exit(0), (error) => {
    console.error(error);
    app.exit(1);
  });
} else {
  // Chromium finishes writing its profile after the app's quit event.
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-webgl-'));
  try {
    const args = [__filename, `--user-data-dir=${profile}`, '--force-device-scale-factor=2'];
    const result = spawnSync(require('electron'), args, { stdio: 'inherit', timeout: 60000 });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
