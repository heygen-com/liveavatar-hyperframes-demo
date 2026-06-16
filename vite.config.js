import { defineConfig } from 'vite';

export default defineConfig({
  root: 'frontend',
  server: {
    port: 3000,
    proxy: {
      '/api': { target: 'http://localhost:4000', changeOrigin: true },
      '/workspace': { target: 'http://localhost:4000', changeOrigin: true }
    }
  }
});
