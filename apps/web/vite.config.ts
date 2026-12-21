import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    strictPort: true,
    // `pnpm dev` runs the api beside this server.
    proxy: { '/v1': { target: 'http://127.0.0.1:4100', changeOrigin: false } },
  },
  // The page's policy allows images from files only, so none may be written into the code.
  build: { outDir: 'dist', sourcemap: true, assetsInlineLimit: 0 },
});
