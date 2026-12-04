// 封面图的磁盘缓存。
//
// 此前所有封面都走 /image 代理直连上游，重启后几百张要重新打一遍。
// 这里按 sha1(url) 存到 <dataDir>/cache/covers/，7 天过期，总量超上限时按 mtime 删最旧的。
// 只缓存图片：音轨太大且带 Range，不适合整份落盘。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './paths';

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

export interface CachedCover {
  body: Buffer;
  contentType: string;
}

function coverDir(): string {
  return path.join(dataDir(), 'cache', 'covers');
}

function baseOf(url: string): string {
  return path.join(coverDir(), crypto.createHash('sha1').update(url).digest('hex'));
}

// content-type 存 sidecar 而不是靠扩展名映射：上游偶尔返回 application/octet-stream，
// 靠扩展名要维护一张映射表，sidecar 记什么就回什么。
export function get(url: string): CachedCover | null {
  try {
    const base = baseOf(url);
    const st = fs.statSync(base);
    if (Date.now() - st.mtimeMs > MAX_AGE_MS) return null;
    const body = fs.readFileSync(base);
    let contentType = 'image/jpeg';
    try {
      const raw = fs.readFileSync(`${base}.type`, 'utf8').trim();
      if (raw) contentType = raw;
    } catch { /* 没有 sidecar 就用默认值 */ }
    return { body, contentType };
  } catch {
    return null;
  }
}

// 临时文件名带 pid 与随机后缀：两个请求同时未命中会各写一次，rename 是原子的，
// 最后写入者胜出且内容一致，不会有半截文件。
export function put(url: string, body: Buffer, contentType: string): void {
  const base = baseOf(url);
  const tmp = `${base}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(coverDir(), { recursive: true, mode: DIR_MODE });
    fs.writeFileSync(tmp, body, { mode: FILE_MODE });
    fs.renameSync(tmp, base);
    fs.writeFileSync(`${base}.type`, contentType, { mode: FILE_MODE });
  } catch {
    // 缓存写不进去只影响下次是否命中，不该影响本次响应
    try { fs.unlinkSync(tmp); } catch { /* 没有临时文件就算了 */ }
  }
}

// 清理过期文件，并在总量超上限时按 mtime 从旧到新删。服务启动时调一次。
export function prune(): void {
  try {
    const dir = coverDir();
    const names = fs.readdirSync(dir);
    const now = Date.now();
    const alive: Array<{ name: string; mtime: number; size: number }> = [];
    for (const name of names) {
      // sidecar 与临时文件跟着主文件走，主文件没了就一起删
      if (name.endsWith('.type') || name.endsWith('.tmp')) continue;
      const full = path.join(dir, name);
      let st: fs.Stats;
      try { st = fs.statSync(full); } catch { continue; }
      if (now - st.mtimeMs > MAX_AGE_MS) {
        removeWithSidecar(full);
        continue;
      }
      alive.push({ name, mtime: st.mtimeMs, size: st.size });
    }
    let total = alive.reduce((sum, f) => sum + f.size, 0);
    if (total <= MAX_TOTAL_BYTES) return;
    alive.sort((a, b) => a.mtime - b.mtime);
    for (const f of alive) {
      if (total <= MAX_TOTAL_BYTES) break;
      removeWithSidecar(path.join(dir, f.name));
      total -= f.size;
    }
  } catch {
    // 目录还不存在或读不了，忽略
  }
}

function removeWithSidecar(full: string): void {
  try { fs.unlinkSync(full); } catch { /* 删不掉不影响本轮清理 */ }
  try { fs.unlinkSync(`${full}.type`); } catch { /* 没有 sidecar */ }
}
