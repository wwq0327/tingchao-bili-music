// 窗口位置与尺寸的记忆。
//
// 托盘常驻类应用要记住用户摆好的位置：每次启动都 center() 等于让用户重新摆一遍。
// 读写 <dataDir>/window-state.json，tmp → fsync → rename 原子写、权限 600，
// 与 lib/store-file.ts 同口径。

import fs from 'node:fs';
import path from 'node:path';

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_DIMENSION = 10000;

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

export interface WindowStateLimits {
  minWidth: number;
  minHeight: number;
}

export function windowStatePath(dir: string): string {
  return path.join(dir, 'window-state.json');
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validDimension(v: unknown, min: number): v is number {
  return isFiniteNumber(v) && v >= min && v <= MAX_DIMENSION;
}

// 读不到、读坏了、字段不合法都退回默认值——不能让窗口创建失败。
export function loadWindowState(dir: string, defaults: WindowState, limits: WindowStateLimits): WindowState {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(windowStatePath(dir), 'utf8'));
  } catch {
    return { ...defaults };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...defaults };
  const src = raw as Record<string, unknown>;
  const out: WindowState = { ...defaults };
  if (validDimension(src.width, limits.minWidth)) out.width = Math.round(src.width);
  if (validDimension(src.height, limits.minHeight)) out.height = Math.round(src.height);
  // x/y 缺失或非法就不设，由调用方走 center()
  if (isFiniteNumber(src.x) && isFiniteNumber(src.y)) {
    out.x = Math.round(src.x);
    out.y = Math.round(src.y);
  }
  if (typeof src.maximized === 'boolean') out.maximized = src.maximized;
  return out;
}

export function saveWindowState(dir: string, state: WindowState): void {
  const file = windowStatePath(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    const fd = fs.openSync(tmp, 'w', FILE_MODE);
    try {
      fs.writeFileSync(fd, JSON.stringify(state, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, FILE_MODE); } catch { /* 某些文件系统不支持 */ }
  } catch {
    // 写不进去只影响下次启动的位置，不该影响本次使用
    try { fs.unlinkSync(tmp); } catch { /* 没有临时文件就算了 */ }
  }
}
