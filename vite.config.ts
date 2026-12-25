import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      '/avax-fuji-p': {
        target: 'https://api.avax-test.network',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/avax-fuji-p/, '/ext/bc/P'),
      },
      '/avax-fuji-c': {
        target: 'https://api.avax-test.network',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/avax-fuji-c/, '/ext/bc/C/rpc'),
      },
      '/avax-mainnet-p': {
        target: 'https://api.avax.network',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/avax-mainnet-p/, '/ext/bc/P'),
      },
      '/avax-mainnet-c': {
        target: 'https://api.avax.network',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/avax-mainnet-c/, '/ext/bc/C/rpc'),
      },
      '/glacier-api': {
        target: 'https://glacier-api.avax.network',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/glacier-api/, ''),
      },
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30000,
  },
});
