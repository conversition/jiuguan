import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { selectDevWebPort } from './dev-web-port.ts';

const webPackage = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string };

// 后端端口跟随 JG_WEB_PORT（审查 4.3 修复）
const webPort = process.env.JG_WEB_PORT ?? '17800';

export default defineConfig(async ({ command }) => ({
  plugins: [react()],
  define: {
    __JG_WEB_VERSION__: JSON.stringify(webPackage.version),
  },
  server: {
    port: command === 'serve' ? (process.env.JG_DEV_WEB_PORT
      ? Number(process.env.JG_DEV_WEB_PORT) : await selectDevWebPort()) : undefined,
    headers: { 'X-JG-Dev-Web': `jiuguan-${process.pid}` },
    // The launcher and backend must agree on the exact browser origin.
    strictPort: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${webPort}`,
        // 后端精确校验 Host 以阻断 DNS rebinding；开发代理必须改写为目标 authority。
        changeOrigin: true,
      },
      // P3 受控 DSH 命名空间；不再给任意根路径或单插件特例做代理。
      '/ext': {
        target: `http://127.0.0.1:${webPort}`,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
  },
}));
