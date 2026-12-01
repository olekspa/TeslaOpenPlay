import { defineConfig } from 'vite';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

function precompressAssets() {
  return {
    name: 'openplay-precompressed-assets',
    apply: 'build',
    async writeBundle(options, bundle) {
      for (const entry of Object.values(bundle)) {
        if (!/\.(?:js|css)$/.test(entry.fileName)) continue;
        // Compress final files, after Vite has finished rewriting chunk contents.
        const file = path.join(options.dir, entry.fileName);
        const source = await readFile(file);
        const brotli = brotliCompressSync(source, {
          params: { [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_QUALITY]: 9 },
        });
        for (const [suffix, compressed] of [['br', brotli], ['gz', gzipSync(source, { level: 9 })]]) {
          if (compressed.length < source.length) {
            await writeFile(`${file}.${suffix}`, compressed);
          }
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [precompressAssets()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
      '/jf': 'http://127.0.0.1:8787',
      '/capture': 'http://127.0.0.1:8787',
    },
  },
});
