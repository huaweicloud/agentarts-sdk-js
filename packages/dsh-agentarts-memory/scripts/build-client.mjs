#!/usr/bin/env node
/**
 * Wrap src/client/index.ts into the DSH client-module registration:
 *
 *   window.__ModuleLoader__.load({ id, factory(require) { ... }, meta })
 *
 * esbuild (provided by the workspace Vite installation) bundles the TypeScript
 * entry, settings definitions, and CSS Module. React and the UI primitives
 * resolve from DSH's module table.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// Resolve from Vite without relying on a pnpm store layout or version.
const require = createRequire(import.meta.url);
const { buildSync } = createRequire(require.resolve('vite'))('esbuild');

const outdir = resolve(here, '../dist/client');
const { outputFiles } = buildSync({
  entryPoints: [resolve(here, '../src/client/index.ts')],
  outdir,
  bundle: true,
  format: 'cjs',
  target: 'es2022',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives/client'],
  write: false,
});

const moduleCode = outputFiles.find(({ path }) => path.endsWith('.js'));
const stylesheet = outputFiles.find(({ path }) => path.endsWith('.css'));
if (!moduleCode || !stylesheet) throw new Error('Expected client JavaScript and CSS output');

mkdirSync(outdir, { recursive: true });
const id = '@huaweicloud/dsh-agentarts-memory';
const registration = `window.__ModuleLoader__.load({id:${JSON.stringify(id)},factory:require=>{var module={exports:{}};var exports=module.exports;
const agentArtsClientCss=${JSON.stringify(stylesheet.text)};
${moduleCode.text}
;return module.exports;},meta:()=>({})});
`;
writeFileSync(resolve(outdir, 'index.js'), registration);
console.log('wrote dist/client/index.js');
