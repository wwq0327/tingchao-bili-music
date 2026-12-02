'use strict';

// 增量构建：源码没变就跳过 tsc，避免每次启动都等一遍编译。
// 用 Node 写而不是 bash，保证 Windows/macOS/Linux 行为一致。

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST_ENTRY = path.join(ROOT, 'dist', 'electron-main.js');
const TSC = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

// 与 tsconfig.json 的 include 保持同步：根级入口 + lib + types。
const ROOT_FILES = ['electron-main.ts', 'preload.ts', 'server.ts', 'verify.ts'];

/** @returns {string[]} */
function sourceFiles() {
  const out = [];
  for (const name of ROOT_FILES) {
    const file = path.join(ROOT, name);
    if (fs.existsSync(file)) out.push(file);
  }
  for (const dir of ['lib', 'types']) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.isFile() && /\.(ts|d\.ts)$/.test(entry.name)) out.push(path.join(abs, entry.name));
    }
  }
  return out;
}

/** @returns {number} */
function newestSourceMtime() {
  let newest = 0;
  for (const file of sourceFiles()) {
    try { newest = Math.max(newest, fs.statSync(file).mtimeMs); } catch { /* 读不到就跳过 */ }
  }
  return newest;
}

/**
 * 需要时运行 tsc。
 * @param {{ force?: boolean }} [options]
 * @returns {boolean} 是否成功（或无需构建）
 */
function ensureBuild(options = {}) {
  const force = Boolean(options.force);

  if (!force && fs.existsSync(DIST_ENTRY)) {
    const built = fs.statSync(DIST_ENTRY).mtimeMs;
    if (newestSourceMtime() <= built) return true;
  }

  if (!fs.existsSync(TSC)) {
    console.error('找不到 TypeScript 编译器。请先在项目根目录运行 npm install。');
    return false;
  }

  const result = spawnSync(process.execPath, [TSC, '-p', path.join(ROOT, 'tsconfig.json')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    console.error('TypeScript 编译失败，已停止启动。');
    return false;
  }
  return true;
}

if (require.main === module) {
  const force = process.argv.includes('--force');
  process.exitCode = ensureBuild({ force }) ? 0 : 1;
}

module.exports = { ensureBuild, sourceFiles, DIST_ENTRY };
