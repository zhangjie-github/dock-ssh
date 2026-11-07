import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
await mkdir('dist-electron', { recursive: true });
for (const entry of ['main', 'preload', 'ssh-worker']) {
  await build({ entryPoints: [`electron/${entry}.ts`], outfile: `dist-electron/${entry}.cjs`, bundle: true, platform: 'node', format: 'cjs', target: 'node22', sourcemap: true, external: ['electron', 'ssh2', 'socks', 'sql.js'] });
}
