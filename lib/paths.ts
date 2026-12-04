// 项目根解析。
//
// 引入 TypeScript 构建后，运行时代码在 dist/ 下，__dirname 与源码目录不再一致。
// 静态资源（public/）放在仓库根，不能跟着编译产物走。
// 这里从当前文件向上找带 package.json 的目录，源码态（lib/）与产物态（dist/lib/）都能命中。
//
// 两类路径要分开：
//   PROJECT_ROOT / PUBLIC_DIR   只读资源，打包后位于 app.asar 内，Electron 的 fs 补丁能直接读。
//   dataDir()                   可写数据，打包后 app.asar 只读，必须落到 userData。
// 可写目录由主进程在 ready 之前写进 TINGCHAO_DATA_DIR；没设（npm run web / verify / 开发态）
// 就退回项目根，行为与之前完全一致。

import fs from 'node:fs';
import path from 'node:path';

function findProjectRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 6; i += 1) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // 找不到 package.json 时退回两级：lib/paths.js → lib → 根（产物态多一级，但不至于指向系统目录）
  return path.resolve(start, '..', '..');
}

export const PROJECT_ROOT = findProjectRoot(__dirname);
export const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

// 惰性求值：electron-main 在 import 之后才设置环境变量，模块顶层算成常量会拿到旧值。
let cachedDataDir: string | null = null;

export function dataDir(): string {
  if (cachedDataDir === null) {
    cachedDataDir = process.env.TINGCHAO_DATA_DIR || PROJECT_ROOT;
    try {
      fs.mkdirSync(cachedDataDir, { recursive: true });
    } catch { /* 目录建不出来时让调用方的 try/catch 兜底 */ }
  }
  return cachedDataDir;
}

export function deviceFile(): string {
  return path.join(dataDir(), 'device.json');
}

export function launchStatusFile(): string {
  return path.join(dataDir(), 'launch-status.json');
}
