import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root:fileURLToPath(new URL('./',import.meta.url)),
  plugins:[react()],
  build:{
    outDir:fileURLToPath(new URL('../../dist/console/',import.meta.url)),
    emptyOutDir:true,
    rollupOptions:{output:{manualChunks(id){if (id.includes('node_modules/antd/') || id.includes('node_modules/@ant-design/')) return 'antd';}}},
  },
  server:{proxy:{
    '/api':'http://127.0.0.1:8080',
    '/live':{target:'ws://127.0.0.1:8080',ws:true,changeOrigin:true},
  }},
});
