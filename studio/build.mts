import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { placeholder } from './embed.mts';

function digest(source: string): string {
  return createHash('sha256').update(source).digest('base64');
}

async function asset(entryPoint: string): Promise<string> {
  const result = await build({
    absWorkingDir: import.meta.dirname,
    entryPoints: [entryPoint],
    bundle: true, minify: true, write: false, platform: 'browser',
    format: 'iife', target: 'es2022', charset: 'utf8', legalComments: 'inline',
    nodePaths: [fileURLToPath(new URL('../site/node_modules/', import.meta.url))],
  });
  const [file] = result.outputFiles;
  if (!file || result.outputFiles.length !== 1) throw new Error('Expected a self-contained Studio asset');
  return file.text;
}

const script = (await asset('main.ts')).replace(/<\/script/gi, '<\\/script');
const css = await asset('styles.css');
const template = readFileSync(new URL('./shell.html', import.meta.url), 'utf8');
const html = template.replace('<!--CSS-->', () => '<style>' + css + '</style>')
  .replace('<!--DATA-->', () => placeholder)
  .replace('<!--APP-->', () => '<script>' + script + '</script>')
  .replace('SCRIPT_HASH', digest(script)).replace('STYLE_HASH', digest(css));
writeFileSync(new URL('./index.html', import.meta.url), html, 'utf8');
