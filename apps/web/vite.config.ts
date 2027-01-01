import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { precompress } from './precompress';

// Load BASE_PATH from monorepo root .env (process.env doesn't auto-load .env files)
const env = loadEnv('', path.resolve(__dirname, '../..'), 'BASE_PATH');

// Normalize base path: ensure leading slash, strip trailing slash, then add trailing slash for Vite
const basePath = env.BASE_PATH?.replace(/\/+$/, '').replace(/^\/?/, '/') || '';

export default defineConfig(({ command }) => ({
  // Dev: use full base path for proxy routing + HMR. Production: relative paths (server injects <base> tag)
  base: command === 'serve' && basePath ? `${basePath}/` : './',
  plugins: [react(), precompress()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      [`^${basePath}/api/`]: {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      [`${basePath}/health`]: {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      [`${basePath}/socket.io`]: {
        target: 'http://localhost:3000',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Without groups, whatever two pages share is a request of its own. A file is named after
          // its content and the names of the files it imports, so a change renames everything
          // above it. These are split so that an update leaves as much as possible in the
          // browser's cache: libraries import nothing of ours, and the entry, which names every
          // page, is imported by none of them.
          groups: [
            { name: 'icons', test: /lucide-react/, priority: 5 },
            {
              name: 'highcharts',
              test: /highcharts\/highcharts\.js|highcharts-react/,
              priority: 5,
            },
            { name: 'vendor', tags: ['$initial'], test: /node_modules/, priority: 4 },
            {
              name: 'common',
              tags: ['$initial'],
              test: (id) => !/index\.html|src\/(App|main)\.tsx/.test(id),
              priority: 3,
            },
            { name: 'shell', test: /components\/layout\/Layout\.tsx/, priority: 2 },
          ],
        },
      },
    },
  },
}));
