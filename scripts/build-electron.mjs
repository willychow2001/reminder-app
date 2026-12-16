import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function main() {
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src/main/index.ts')],
    outfile: path.join(rootDir, 'dist/main/index.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    external: ['electron', 'node:sqlite'],
    sourcemap: true,
  });

  const preloadOutfile = path.join(rootDir, 'dist/preload/index.cjs');
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src/preload/index.ts')],
    outfile: preloadOutfile,
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'chrome156',
    external: ['electron'],
    sourcemap: true,
  });

  // Enforce Electron 45 sandboxed preload restrictions (no Node globals/modules)
  const preloadBundle = readFileSync(preloadOutfile, 'utf8');
  const forbiddenPatterns = [
    { name: 'node: import', pattern: /require\(["']node:/ },
    { name: 'Node core module import', pattern: /require\(["'](?:fs|path|url|events|timers|buffer)["']\)/ },
    { name: 'setImmediate/clearImmediate', pattern: /\b(?:setImmediate|clearImmediate)\b/ },
    { name: 'Buffer global usage', pattern: /\bBuffer\s*\./ },
  ];

  const violations = forbiddenPatterns
    .filter(({ pattern }) => pattern.test(preloadBundle))
    .map(({ name }) => name);

  if (violations.length > 0) {
    throw new Error(
      `Preload bundle violates Electron 45 sandboxed preload rules (${violations.join(', ')}) in ${preloadOutfile}`,
    );
  }

  console.log('Built main and preload bundles; sandboxed preload check PASSED.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
