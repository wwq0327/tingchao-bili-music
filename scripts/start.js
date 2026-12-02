'use strict';

// @ts-check

// 跨平台启动器：npm start 与 start.sh 都走这里。
// 业务逻辑不关心平台；只有 Electron 的启动参数和环境变量需要按平台区分。

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ensureBuild } = require('./build.js');

// 这些变量是宿主终端/沙箱注入的。应用只访问 127.0.0.1 与 B 站（Node 直连），
// Chromium 对回环地址的代理豁免各版本不一，统一清掉以免页面空白。
const PROXY_VARS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy',
];

// 仅 Linux 需要：XWayland 后端保证托盘事件/窗口前置正常；
// no-sandbox 与 GPU 开关用于无沙箱、无 GPU 的桌面/容器环境。
const LINUX_FLAGS = [
  '--ozone-platform-hint=x11',
  '--no-sandbox',
  '--disable-gpu',
  '--disable-software-rasterizer',
];

/** @type {NodeJS.Signals[]} */
const SHUTDOWN_SIGNALS = ['SIGINT', 'SIGTERM'];

/**
 * @param {NodeJS.Platform} platform
 * @param {string[]} [extraArgs]
 * @returns {{ env: NodeJS.ProcessEnv, args: string[] }}
 */
function buildLaunchConfig(platform, extraArgs = []) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const name of PROXY_VARS) delete env[name];
  env.NO_PROXY = '127.0.0.1,localhost';
  env.no_proxy = '127.0.0.1,localhost';

  // 源码迁到 TypeScript 后，Electron 跑的是编译产物；入口在 dist/ 下。
  const appEntry = path.join(__dirname, '..', 'dist', 'electron-main.js');
  const args = platform === 'linux' ? [...LINUX_FLAGS, appEntry] : [appEntry];
  return { env, args: [...args, ...extraArgs] };
}

/** @returns {string} */
function resolveElectron() {
  try {
    // electron 包在 Node 里 require 时返回可执行文件路径，类型声明却是 Electron API，
    // 先当 unknown 再收窄，避免把运行时返回值误当成模块对象。
    const binary = /** @type {unknown} */ (require('electron'));
    if (typeof binary === 'string' && fs.existsSync(binary)) return binary;
  } catch { /* 下面统一给出可操作的报错 */ }
  console.error('找不到 Electron 可执行文件。请先在项目根目录运行 npm install。');
  process.exit(1);
}

function main() {
  if (!ensureBuild()) process.exit(1);
  const electron = resolveElectron();
  const { env, args } = buildLaunchConfig(process.platform, process.argv.slice(2));
  const child = spawn(electron, args, { env, stdio: 'inherit' });

  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, () => {
      try { child.kill(signal); } catch { /* 子进程可能已退出 */ }
    });
  }
  child.on('error', (err) => {
    console.error(`Electron 启动失败：${err.message}`);
    process.exitCode = 1;
  });
  child.on('close', (code, signal) => {
    if (signal) {
      // 归一化：被信号终止时给一个非零退出码，便于脚本判断
      process.exitCode = 1;
    } else {
      process.exitCode = code === null ? 1 : code;
    }
  });
}

if (require.main === module) main();

module.exports = { buildLaunchConfig, LINUX_FLAGS, PROXY_VARS };
