// 进程内 TTL 缓存：命中、过期、淘汰、并发去重、drop 连在途一起清。
// 纯内存，不打网络。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const cache = require(path.join(__dirname, '../dist/lib/cache.js'));

test('set/get 命中与过期', () => {
  cache.set('t:hit', 1, 1000);
  assert.equal(cache.get('t:hit'), 1);
  cache.set('t:gone', 2, -1);
  assert.equal(cache.get('t:gone'), null, 'TTL 已过的条目读不到');
  assert.equal(cache.get('t:missing'), null);
});

test('wrap 缓存命中后不再执行 producer', async () => {
  let calls = 0;
  const producer = async () => { calls += 1; return { n: calls }; };
  const a = await cache.wrap('t:wrap', 1000, producer);
  const b = await cache.wrap('t:wrap', 1000, producer);
  assert.deepEqual(a, b);
  assert.equal(calls, 1, '第二次应命中缓存');
});

test('wrap 并发同 key 只打一次上游', async () => {
  let calls = 0;
  const producer = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return calls;
  };
  const results = await Promise.all([
    cache.wrap('t:inflight', 1000, producer),
    cache.wrap('t:inflight', 1000, producer),
    cache.wrap('t:inflight', 1000, producer),
  ]);
  assert.equal(calls, 1, '在途请求应被复用');
  assert.deepEqual(results, [1, 1, 1]);
});

test('wrap 失败后不复用已失败的 Promise', async () => {
  let calls = 0;
  const producer = async () => { calls += 1; throw new Error('boom'); };
  await assert.rejects(() => cache.wrap('t:fail', 1000, producer), /boom/);
  await assert.rejects(() => cache.wrap('t:fail', 1000, producer), /boom/);
  assert.equal(calls, 2, '失败必须清掉在途记录，否则后续请求一直复用失败的 Promise');
});

test('drop 连在途请求一起清，刷新才真的绕过缓存', async () => {
  let calls = 0;
  const producer = async () => { calls += 1; return calls; };
  const pending = cache.wrap('t:drop', 1000, producer);
  cache.drop('t:drop');
  const after = await cache.wrap('t:drop', 1000, producer);
  await pending;
  assert.equal(after, 2, 'drop 之后的新请求应重新执行 producer');
});

test('条目数超上限时先清过期项', () => {
  // 塞满 600 条已过期的，再写一条新的：过期项应被清掉，不至于把新条目挤掉。
  for (let i = 0; i < 600; i += 1) cache.set(`t:bulk:${i}`, i, -1);
  cache.set('t:bulk:keep', 'ok', 1000);
  assert.equal(cache.get('t:bulk:keep'), 'ok');
});
