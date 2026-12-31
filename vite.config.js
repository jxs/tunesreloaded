import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// Minimal config: keep this repo layout, bundle main.js graph,
// and serve static assets (like ipod_manager.js/.wasm) from /public.
export default defineConfig({
  // Relative base so the built site works when hosted under a subpath
  // (GitHub Pages project sites live at /<repo>/, not at the domain root).
  base: './',
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        about: resolve(__dirname, 'about.html'),
      },
    },
  },
  optimizeDeps: {
    // ffmpeg.wasm spawns a module worker; Vite's dep optimizer can break the worker URL
    // and produce missing ".../.vite/deps/worker.js?worker_file&type=module" errors.
    exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'],
  },
  server: {
    port: 8080,
    strictPort: true,
    headers: {
      // Required for SharedArrayBuffer (ffmpeg.wasm) in modern browsers.
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
  },
});

