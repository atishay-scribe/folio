const { randomUUID } = require('crypto');
const { createReadStream } = require('fs');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { fileURLToPath } = require('url');

// Codex puts the local hostname in OSC 8 file URLs. A link from an SSH
// session must never resolve to the same path on this Mac.
function createPreview(uri) {
  try {
    const file = new URL(uri);
    if (file.protocol !== 'file:' || (file.hostname && file.hostname !== os.hostname().toLowerCase())) return null;
    file.hostname = '';
    const filename = fileURLToPath(file);
    if (!/\.html?$/i.test(filename) || filename.includes('\0')) return null;
    const id = randomUUID();
    const name = path.basename(filename);
    const url = `folio-preview://${id}/${encodeURIComponent(name)}${file.search}${file.hash}`;
    return { id, filename, name, url };
  } catch {
    return null;
  }
}

const assetTypes = {
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
};

const policy = [
  "default-src 'none'", "base-uri 'none'", "form-action 'none'",
  "script-src 'unsafe-inline' folio-preview:", "style-src 'unsafe-inline' folio-preview:",
  'img-src folio-preview: data: blob:', 'font-src folio-preview: data:',
].join('; ');

// Serve only the selected document and its local assets. Never give an
// interactive preview the file:// privileges of the terminal window.
async function previewResponse(preview, url) {
  const missing = () => new Response('Could not load this file. Check the path and try reloading.', { status: 404 });
  if (!preview || url.hostname !== preview.id) return missing();
  try {
    const resource = decodeURIComponent(url.pathname.slice(1));
    const type = resource === preview.name ? 'text/html; charset=utf-8' : assetTypes[path.extname(resource).toLowerCase()];
    if (!type || path.isAbsolute(resource) || resource.split('/').includes('..')) return missing();
    const root = await fs.realpath(path.dirname(preview.filename));
    const file = await fs.realpath(path.join(root, resource));
    const relative = path.relative(root, file);
    if (relative.startsWith('../') || path.extname(file) !== path.extname(resource)) return missing();
    if (!(await fs.stat(file)).isFile()) return missing();
    return new Response(Readable.toWeb(createReadStream(file)), {
      headers: {
        'Content-Type': type,
        'Content-Security-Policy': policy,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': 'null', // sandboxed frames have an opaque origin
      },
    });
  } catch {
    return missing();
  }
}

module.exports = { createPreview, previewResponse };
