// Server statico minimale per dist/ (sviluppo e test). PORT=8080 di default.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

export function serve(port = Number(process.env.PORT || 8080)) {
  const srv = createServer(async (req, res) => {
    let p = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (p.endsWith('/')) p += 'index.html';
    if (p.includes('..')) { res.writeHead(400).end(); return; }
    try {
      const body = await readFile(join(root, p));
      res.writeHead(200, { 'content-type': types[extname(p)] || 'application/octet-stream', 'cache-control': 'no-cache', 'referrer-policy': 'no-referrer' }).end(body);
    } catch { res.writeHead(404).end('not found'); }
  });
  return new Promise(resolve => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

if (import.meta.url === 'file://' + process.argv[1]) {
  const s = await serve();
  console.log('http://localhost:' + s.address().port);
}
