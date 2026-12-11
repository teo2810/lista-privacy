// Copia public/ e src/ in dist/ e inserisce l'id di build (hash dei file) nel service worker.
import { cpSync, rmSync, readFileSync, writeFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
cpSync(join(root, 'public'), dist, { recursive: true });
cpSync(join(root, 'src'), join(dist, 'src'), { recursive: true });

function walk(dir) {
  return readdirSync(dir).sort().flatMap(f => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const hash = createHash('sha256');
for (const f of walk(dist)) if (!f.endsWith('sw.js')) hash.update(relative(dist, f).split(sep).join('/')).update(readFileSync(f));
const id = hash.digest('hex').slice(0, 12);
const swPath = join(dist, 'sw.js');
writeFileSync(swPath, readFileSync(swPath, 'utf8').replaceAll('__BUILD_ID__', id));
console.log('build ok', id);
