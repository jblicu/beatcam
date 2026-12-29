/**
 * Minimal static server for local development. No dependencies, loopback only.
 *
 * Exists because `python` on this machine resolves to the Microsoft Store stub,
 * and because correct MIME types matter here: a module served as
 * application/octet-stream is silently refused by the browser, and .wasm must
 * be application/wasm for streaming compilation to work.
 */

import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = Number(process.env.PORT || 8790);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.map': 'application/json; charset=utf-8',
};

function safePath(urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const rel = normalize(decoded).replace(/^(\.\.[/\\])+/, '');
  const full = join(ROOT, rel);
  // refuse anything that escaped the project directory
  if (full !== ROOT && !full.startsWith(ROOT + sep)) return null;
  return full;
}

async function handler (req, res) {
  let target = safePath(req.url || '/');
  if (!target) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  try {
    let info = await stat(target);
    if (info.isDirectory()) {
      target = join(target, 'index.html');
      info = await stat(target);
    }

    res.writeHead(200, {
      'Content-Type': TYPES[extname(target).toLowerCase()] || 'application/octet-stream',
      'Content-Length': info.size,
      // always revalidate: a cached module during development wastes an hour
      'Cache-Control': 'no-store',
    });
    createReadStream(target).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

/**
 * Bind both loopback stacks. On Windows `localhost` resolves to ::1 first, so a
 * 127.0.0.1-only bind leaves the browser relying on fallback. Using `localhost`
 * matters because Chrome and Edge exempt that name from HTTPS-First mode while
 * force-upgrading a bare IP, which fails with ERR_SSL_PROTOCOL_ERROR.
 *
 * Still loopback only. Never bind 0.0.0.0 here; that publishes the project to
 * the local network.
 */
const HOSTS = ['127.0.0.1', '::1'];
let listening = 0;
let reported = false;

function announce () {
  if (reported) { return; }
  reported = true;
  // Print the directory, not just the port: the usual mistake is running a copy
  // of this script that lives in another project and serving the wrong tree.
  console.log(`serving  ${ROOT}`);
  console.log(`at       http://localhost:${PORT}/`);
  console.log('Ctrl+C to stop.');
}

for (const host of HOSTS) {
  const server = createServer(handler);

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      // Only fatal if we have nothing serving. One stack failing while the
      // other is up must not take down a working server.
      if (listening > 0) {
        console.warn(`note: ${host} was already bound on ${PORT}, continuing on the other stack.`);
        return;
      }
      console.error(`Port ${PORT} is already in use, so nothing was started.`);
      console.error('Something else is already serving on it. Either stop that, or');
      console.error(`pick another port:   $env:PORT=8792; node tools/serve.mjs`);
      console.error('');
      console.error('To see what holds it:');
      console.error(`  Get-NetTCPConnection -LocalPort ${PORT} -State Listen | ForEach-Object { Get-Process -Id $_.OwningProcess }`);
      process.exit(1);
    }
    // A host that cannot be bound at all (IPv6 disabled) is not fatal as long
    // as the other one came up.
    if (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL') {
      if (listening === 0 && host === HOSTS[HOSTS.length - 1]) {
        console.error(`Could not bind any loopback address on port ${PORT}.`);
        process.exit(1);
      }
      return;
    }
    throw err;
  });

  server.listen(PORT, host, () => {
    listening++;
    announce();
  });
}
