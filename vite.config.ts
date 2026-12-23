import { defineConfig, type Plugin } from 'vite';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Recursively list files in a folder, as forward-slash paths relative to it. */
function listFiles(dir: string, root = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full, root));
    else out.push(relative(root, full).split('\\').join('/'));
  }
  return out;
}

/**
 * Generates dist/sw.js: precaches every built asset plus the public folder so
 * the app opens with no signal. The cache name is a hash of the build output,
 * so every new build produces a new service worker and an "Update ready" prompt.
 */
function serviceWorkerPlugin(): Plugin {
  return {
    name: 'fogsight-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const hash = createHash('sha256');
      const built: string[] = [];
      for (const [fileName, item] of Object.entries(bundle)) {
        if (fileName.endsWith('.map')) continue;
        built.push(fileName);
        hash.update(fileName);
        hash.update(item.type === 'chunk' ? item.code : item.source);
      }
      const template = readFileSync('src/sw-template.js', 'utf8');
      hash.update(template);
      const publicFiles = listFiles('public');
      for (const f of publicFiles) hash.update(f).update(readFileSync(join('public', f)));
      const assets = ['./', ...[...built, ...publicFiles].sort().map((f) => './' + f)];
      const version = hash.digest('hex').slice(0, 12);
      const source = template
        .replace('__FOGSIGHT_VERSION__', version)
        .replace('"__FOGSIGHT_ASSETS__"', JSON.stringify(assets));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

export default defineConfig({
  // Relative base so the same build works at a domain root (Cloudflare Pages)
  // and in a sub-folder (GitHub Pages project sites).
  base: './',
  build: { target: 'es2020', sourcemap: false, assetsInlineLimit: 0 },
  plugins: [serviceWorkerPlugin()],
  test: { include: ['tests/**/*.test.ts'], environment: 'node' },
} as never);
