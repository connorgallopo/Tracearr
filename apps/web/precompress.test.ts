import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import { precompress } from './precompress';

let root: string;
const dist = (name = '') => join(root, 'dist', name);

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'precompress-'));
  mkdirSync(join(root, 'public'));
  const long = 'a line that repeats, '.repeat(200);
  writeFileSync(
    join(root, 'index.html'),
    `<!-- ${long} --><script type="module" src="/main.js"></script>`
  );
  writeFileSync(join(root, 'main.js'), `document.title = ${JSON.stringify(long)};`);
  writeFileSync(join(root, 'public/logo.svg'), `<svg><!-- ${long} --></svg>`);
  writeFileSync(join(root, 'public/small.json'), '{}');
  writeFileSync(join(root, 'public/photo.png'), long);
  await build({ root, configFile: false, logLevel: 'silent', plugins: [precompress()] });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('precompress', () => {
  it('writes a brotli and a gzip copy with the same content beside each text file', () => {
    const script = `assets/${readdirSync(dist('assets')).find((name) => name.endsWith('.js'))}`;
    for (const name of [script, 'logo.svg']) {
      const plain = readFileSync(dist(name));
      expect(brotliDecompressSync(readFileSync(dist(`${name}.br`))).equals(plain), name).toBe(true);
      expect(gunzipSync(readFileSync(dist(`${name}.gz`))).equals(plain), name).toBe(true);
    }
  });

  it('writes none for index.html, which the server rewrites', () => {
    expect(existsSync(dist('index.html'))).toBe(true);
    expect(existsSync(dist('index.html.br'))).toBe(false);
    expect(existsSync(dist('index.html.gz'))).toBe(false);
  });

  it('leaves tiny files and images alone', () => {
    expect(
      readdirSync(dist())
        .filter((name) => /^(small|photo)/.test(name))
        .sort()
    ).toEqual(['photo.png', 'small.json']);
  });
});
