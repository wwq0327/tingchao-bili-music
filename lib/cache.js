'use strict';

// @ts-check

// 进程内 TTL 缓存。目的不是省内存，是省请求：
// B 站接口翻页太快会触发风控，缓存能显著降低命中概率。

const store = new Map();
const MAX_ENTRIES = 600;

function get(key) {
  const entry = store.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expire) {
    store.delete(key);
    return null;
  }
  return entry.value;
}

function set(key, value, ttlMs) {
  if (store.size >= MAX_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of store) {
      if (now > v.expire) store.delete(k);
    }
    if (store.size >= MAX_ENTRIES) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
  }
  store.set(key, { value, expire: Date.now() + ttlMs });
}

async function wrap(key, ttlMs, producer) {
  const hit = get(key);
  if (hit !== null) return hit;
  const value = await producer();
  set(key, value, ttlMs);
  return value;
}

// 主动丢弃某条缓存。刷新按钮需要「绕过缓存」时用它。
function drop(key) {
  store.delete(key);
}

// 清空全部缓存。登录身份切换后调用，避免读到旧身份的数据。
function clear() {
  store.clear();
}

function stats() {
  return { entries: store.size };
}

module.exports = { get, set, wrap, drop, clear, stats };
