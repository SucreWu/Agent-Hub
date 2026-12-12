import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // 保留浏览器的 Host 和 Origin，让后端按开发页面的主机和端口校验同源。
      // 自定义 hosts 域名不在后端本机 Host 白名单内，即使指向回环地址也会被拒绝。
      '/api': { target: 'http://127.0.0.1:3890', changeOrigin: false },
      '/ws': { target: 'ws://127.0.0.1:3890', changeOrigin: false, ws: true },
    },
  },
});
