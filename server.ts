// 纯网页版入口：不带 Electron 外壳，用系统浏览器打开。
// 只监听回环地址，语义与桌面版内嵌服务一致。

import { createAppServer } from './lib/app-server';
import { PUBLIC_DIR } from './lib/paths';

const PORT = Number(process.env.PORT || 3100);
const HOST = process.env.HOST || '127.0.0.1';

const server = createAppServer({
  publicDir: PUBLIC_DIR,
  envCookie: process.env.BILI_COOKIE || '',
});

server.listen(PORT, HOST, () => {
  console.log(`听潮 · B 站音乐（网页版）已启动：http://${HOST}:${PORT}`);
});
