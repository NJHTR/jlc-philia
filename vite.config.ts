import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  server: {
    proxy: {
      '/api': {
        // 默认指向本地运行时（jlc serve），不再是 Java 后端
        target: process.env.VITE_API_TARGET || 'http://127.0.0.1:18099',
        changeOrigin: true,
      },
    },
  },
});
