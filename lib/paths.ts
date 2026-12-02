// 项目根解析。
//
// 引入 TypeScript 构建后，运行时代码在 dist/ 下，__dirname 与源码目录不再一致。
// 静态资源（public/）、device.json、launch-status.json 都放在仓库根，不能跟着编译产物走。
// 这里从当前文件向上找带 package.json 的目录，源码态（lib/）与产物态（dist/lib/）都能命中。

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
export const DEVICE_FILE = path.join(PROJECT_ROOT, 'device.json');
export const LAUNCH_STATUS_FILE = path.join(PROJECT_ROOT, 'launch-status.json');
