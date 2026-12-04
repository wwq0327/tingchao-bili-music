// 进程内 TTL 缓存。目的不是省内存，是省请求：
// B 站接口翻页太快会触发风控，缓存能显著降低命中概率。

interface CacheEntry {
  value: unknown;
  expire: number;
}

const store = new Map<string, CacheEntry>();
const MAX_ENTRIES = 600;

// 在途请求表。命中判断与写入之间隔着 await，不去重的话同 key 的并发请求会各打一次上游——
// 而缓存存在的意义正是省请求、躲风控（发现页切分类时同时有 feed 搜索、歌单搜索、4 并发 view 探测）。
const inflight = new Map<string, Promise<unknown>>();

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
  // 同 key 已有在途请求就复用它，避免并发时重复打上游。
  const pending = inflight.get(key);
  if (pending) return pending as Promise<T>;
  const task = (async () => {
    const value = await producer();
    set(key, value, ttlMs);
    return value;
  })();
  inflight.set(key, task);
  try {
    return await task;
  } finally {
    // 成功失败都要清：失败不清会让后续请求一直复用一个已经失败的 Promise。
    inflight.delete(key);
  }
}

// 主动丢弃某条缓存。刷新按钮需要「绕过缓存」时用它。
// 必须连在途请求一起清：只清 store 的话，紧接着的请求会复用 drop 之前的 Promise 拿到旧数据，
// 刷新就等于没点。
export function drop(key: string): void {
  store.delete(key);
  inflight.delete(key);
}
