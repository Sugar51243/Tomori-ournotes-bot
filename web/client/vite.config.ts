import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
    plugins: [vue()],
    resolve: {
        alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
    },
    server: {
        port: 5173,
        // 开发时把 /api 转给后端, 浏览器看到的是同源 —— Cookie 与 CSRF 校验都不用特殊处理
        proxy: {
            '/api': { target: 'http://127.0.0.1:3003', changeOrigin: false },
        },
    },
    build: {
        outDir: 'dist',
        emptyOutDir: true,
        // 出图结果是 base64, 分包收益不大; 只把 vue 全家桶单独拆出来便于缓存
        rollupOptions: {
            output: {
                manualChunks: {
                    vendor: ['vue', 'vue-router', 'pinia'],
                    markdown: ['marked', 'dompurify'],
                },
            },
        },
        chunkSizeWarningLimit: 900,
    },
});
