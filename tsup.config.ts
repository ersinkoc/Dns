import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/plugins/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  // Shared chunks so both entries use the same classes (instanceof DnsError) and module state
  splitting: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  minify: false,
});
