import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [react()],
  base: '/liff/',
  resolve: { alias: { '@student-id-number': fileURLToPath(new URL('../shared/studentIdNumber.cjs', import.meta.url)) } },
  optimizeDeps: { include: ['@student-id-number'] },
  build: {
    outDir: '../../server/public/liff',
    emptyOutDir: true,
    commonjsOptions: { include: [/node_modules/, /studentIdNumber\.cjs$/] },
  },
  server: { port: 3001, proxy: { '/api': 'http://localhost:3000' }, fs: { allow: ['..'] } }
});
