import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
await mkdir('dist/ops-ui', { recursive: true });
await build({
  entryPoints: ['web/ui.js'],
  bundle: true,
  minify: true,
  outdir: 'dist/ops-ui',
  loader: { '.woff2': 'file', '.png': 'file' },
  assetNames: '[name]-[hash]',
  legalComments: 'eof',
});
await copyFile('web/index.html', 'dist/ops-ui/index.html');
