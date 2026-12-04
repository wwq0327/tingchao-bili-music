'use strict';

// @ts-check

// 图标生成入口：npm run icons。
// make-icons.js 必须以 Electron 身份运行（要用 BrowserWindow 光栅化 SVG），
// 而套壳终端里可能带着 ELECTRON_RUN_AS_NODE，直接把 Electron 当 Node 跑会失败。

const path = require('node:path');
const { spawnSync } = require('node:child_process');

/** @type {string} */
// require('electron') 在普通 Node 里返回二进制路径
const electron = require('electron');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const result = spawnSync(electron, [path.join(__dirname, 'make-icons.js')], {
  stdio: 'inherit',
  env,
});

if (result.error) {
  console.error('启动 Electron 失败：', result.error.message);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
