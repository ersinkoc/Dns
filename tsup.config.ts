import { defineConfig } from 'tsup';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Plugin } from 'esbuild';

/**
 * The browser build swaps the Node platform modules (UDP/TCP sockets,
 * node:crypto, node:url) for their browser counterparts
 * (src/platform/node/* -> src/platform/browser/*). With `platform: 'browser'`
 * esbuild fails the build if any `node:` import is left.
 */
const browserPlatform: Plugin = {
  name: 'browser-platform',
  setup(build) {
    build.onResolve({ filter: /\/platform\/node\/[a-z]+\.js$/ }, (args) => ({
      path: fileURLToPath(
        new URL(
          args.path.replace('/platform/node/', '/platform/browser/').replace(/\.js$/, '.ts'),
          pathToFileURL(args.importer)
        )
      ),
    }));
  },
};

export default defineConfig([
  {
    entry: ['src/index.ts', 'src/plugins/index.ts'],
    format: ['cjs', 'esm'],
    dts: true,
    // Shared chunks so both entries use the same classes (instanceof DnsError) and module state
    splitting: true,
    sourcemap: true,
    // `npm run build` empties dist/ first (both configs build in parallel)
    clean: false,
    treeshake: true,
    minify: false,
  },
  {
    entry: { index: 'src/index.ts', 'plugins/index': 'src/plugins/index.ts' },
    outDir: 'dist/browser',
    // CommonJS too, for require('@oxog/dns/browser') (Node 18 cannot require() ESM)
    format: ['esm', 'cjs'],
    platform: 'browser',
    target: 'es2022',
    dts: false,
    splitting: true,
    sourcemap: true,
    clean: false,
    treeshake: true,
    minify: false,
    esbuildPlugins: [browserPlatform],
  },
]);
