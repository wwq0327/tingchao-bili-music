// 应用级错误日志。
//
// 打包成 AppImage / NSIS / dmg 后没有终端，console.error 什么都看不到——
// 服务层未归类错误、启动失败、存储异常都只能靠用户描述来猜。
// 参照 lib/store-file.ts 里 logs/store.log 的既有做法：截断、权限 600、写失败静默。

import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './paths';

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const LOG_MAX_BYTES = 128 * 1024;

export function appLogPath(): string {
  return path.join(dataDir(), 'logs', 'app.log');
}

// 只记文本行。调用方负责把 Error 转成字符串，Error 的 stack 比 message 更能定位问题。
export function writeAppLog(context: string, message: string): void {
  try {
    const file = appLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.truncateSync(file, 0);
    } catch { /* 首次写入还没有文件 */ }
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${context}: ${message}\n`, { mode: FILE_MODE });
  } catch { /* 日志失败不能再抛，否则会把原始错误盖掉 */ }
}

// 落盘的同时保留 console.error：开发态仍然希望直接在终端看到。
export function logError(context: string, err: unknown): void {
  const message = err instanceof Error ? (err.stack || err.message) : String(err);
  writeAppLog(context, message);
  console.error(`[${context}] ${message}`);
}
