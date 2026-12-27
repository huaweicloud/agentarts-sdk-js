#!/usr/bin/env node
/**
 * Wrap src/client/index.ts into the DSH client-module registration:
 *
 *   window.__ModuleLoader__.load({ id, factory(require) { ... }, meta })
 *
 * esbuild (a transitive devDependency of vitest) strips the TypeScript
 * syntax; this script then appends the factory head that runs the file's
 * body once and returns module.exports. React is a module-table word the
 * factory requires at call time, so no dependency bundling is needed.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// esbuild ships as the repo's transitive devDependency (vitest) in the pnpm
// virtual store; resolve its lib entry relative to this script.
const candidates = [
  resolve(here, '../../../node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/lib/main.js'),
  resolve(here, '../../../node_modules/esbuild/lib/main.js'),
];
const esbuildEntry = candidates.find((path) => {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
});
if (esbuildEntry === undefined)
  throw new Error('esbuild entry not found; run pnpm install at the repo root');
const { transformSync } = createRequire(import.meta.url)(esbuildEntry);

const source = readFileSync(resolve(here, '../src/client/index.ts'), 'utf8');
// A plain script body (no module wrapper): exports go through the moduleExports
// bridge the source maintains, and the registration wrapper owns the factory.
const { code } = transformSync(source, { loader: 'ts', format: 'cjs', target: 'es2022' });

mkdirSync(resolve(here, '../dist/client'), { recursive: true });
const id = '@huaweicloud/dsh-agentarts-memory';
const registration = `window.__ModuleLoader__.load({id:${JSON.stringify(id)},factory:require=>{var module={exports:{}};var exports=module.exports;
${code}
;return module.exports;},meta:()=>({})});
`;
writeFileSync(resolve(here, '../dist/client/index.js'), registration);
console.log('wrote dist/client/index.js');
