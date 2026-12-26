import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import type { Plugin } from 'vite';

const toBrotli = promisify(brotliCompress);
const toGzip = promisify(gzip);

// No .html: the server writes the base path into index.html when it sends it.
const TEXT_FILE = /\.(js|css|svg|json|webmanifest)$/;
const MIN_BYTES = 1024;

async function compressFile(path: string): Promise<void> {
  const plain = await readFile(path);
  if (plain.length < MIN_BYTES) return;
  const copies = await Promise.all([
    toBrotli(plain, { params: { [constants.BROTLI_PARAM_SIZE_HINT]: plain.length } }),
    toGzip(plain, { level: constants.Z_BEST_COMPRESSION }),
  ]);
  await Promise.all(copies.map((copy, i) => writeFile(`${path}${i === 0 ? '.br' : '.gz'}`, copy)));
}

/** Writes a .br and a .gz copy beside each text file of the build, for the server to send as they are. */
export function precompress(): Plugin {
  let outDir: string;
  return {
    name: 'precompress',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    writeBundle: {
      order: 'post',
      async handler() {
        const files = await readdir(outDir, { recursive: true });
        await Promise.all(
          files
            .filter((file) => TEXT_FILE.test(file))
            .map((file) => compressFile(join(outDir, file)))
        );
      },
    },
  };
}
