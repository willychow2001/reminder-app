import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const projectRoot = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root: fileURLToPath(new URL('./tauri-shell', import.meta.url)),
  plugins: [react()],
  base: './',
  build: {
    outDir: `${projectRoot}/dist/tauri-renderer`,
    emptyOutDir: true,
    target: 'esnext',
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./tauri-shell/index.html', import.meta.url)),
        sticky: fileURLToPath(new URL('./tauri-shell/sticky.html', import.meta.url)),
      },
    },
  },
});
