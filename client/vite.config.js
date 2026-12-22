import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // changeOrigin は付けない（Host を書き換えるとサーバーの Origin 照合に落ちる）。下の /attachments も同じ
      '/ws': {
        target: 'ws://localhost:3000',
        ws: true,
      },
      '/preview': {
        target: 'http://localhost:3000',
      },
      // 添付のアップロード
      '/attachments': {
        target: 'http://localhost:3000',
      },
    },
  },
});
