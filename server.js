'use strict';

// @ts-check

const path = require('node:path');
const { createAppServer } = require('./lib/app-server');

const PORT = Number(process.env.PORT || 3100);
const HOST = process.env.HOST || '127.0.0.1';

const server = createAppServer({
  publicDir: path.join(__dirname, 'public'),
  envCookie: process.env.BILI_COOKIE || '',
});

server.listen(PORT, HOST, () => {
  console.log(`听潮 · B 站音乐（网页版）已启动：http://${HOST}:${PORT}`);
});
