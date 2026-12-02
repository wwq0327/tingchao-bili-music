// 进程内 TTL 缓存。目的不是省内存，是省请求：
// B 站接口翻页太快会触发风控，缓存能显著降低命中概率。

interface CacheEntry {
  value: unknown;
  expire: number;
}

const store = new Map<string, CacheEntry>();
const MAX_ENTRIES = 600;

export function get<T = unknown>(key: string): T | null {
  const entry = store.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expire) {
    store.delete(key);
    return null;
  }
  return entry.value as T;
}

export function set(key: string, value: unknown, ttlMs: number): void {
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

export async function wrap<T>(key: string, ttlMs: number, producer: () => Promise<T>): Promise<T> {
  const hit = get<T>(key);
  if (hit !== null) return hit;
  const value = await producer();
  set(key, value, ttlMs);
  return value;
}

// 主动丢弃某条缓存。刷新按钮需要「绕过缓存」时用它。
export function drop(key: string): void {
  store.delete(key);
}

// 清空全部缓存。登录身份切换后调用，避免读到旧身份的数据。
export function clear(): void {
  store.clear();
}

export function stats(): { entries: number } {
  return { entries: store.size };
}
