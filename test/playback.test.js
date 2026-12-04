// 播放体验三项（倍速 / 断点续播 / 响度均衡）的数据层与纯函数。
// 与 store-web.test.js 同一套手法：把 public/store.js 丢进 vm，模拟浏览器环境，
// 这样测的是真正在浏览器里跑的那份代码，不是另一份复刻。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const STORE_SRC = fs.readFileSync(path.join(__dirname, '../public/store.js'), 'utf8');
const DB_KEY = 'bili-music-desktop-v1';

// vm 里的对象原型与这里不同，deepStrictEqual 会因原型失败；统一过一遍 JSON。
const plain = (v) => JSON.parse(JSON.stringify(v));

function loadStore(seed) {
  const storage = { [DB_KEY]: seed ? JSON.stringify(seed) : null };
  const ctx = {
    console,
    window: { addEventListener() {} },
    localStorage: {
      getItem: (k) => (k in storage ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); },
    },
  };
  ctx.window.localStorage = ctx.localStorage;
  vm.createContext(ctx);
  vm.runInContext(STORE_SRC, ctx);
  return { Store: ctx.window.Store, storage };
}

const baseDb = (version) => ({
  version,
  albums: [{ id: 'default', name: '默认歌单', tracks: [], createdAt: 1 }],
  liked: [],
  history: [],
  savedPlaylists: [],
  playStats: {},
  disliked: [],
  settings: { quality: 'auto', volume: 0.8, loop: 'list', cookie: '', loginUser: null },
});

test('v5 备份里的非法倍速折回 1', () => {
  const seed = baseDb(5);
  seed.settings.rate = 0.5;
  const { Store } = loadStore(seed);
  assert.equal(Store.getSetting('rate'), 1);
});

test('字符串倍速不被接受', () => {
  const seed = baseDb(5);
  seed.settings.rate = '1.5';
  const { Store } = loadStore(seed);
  assert.equal(Store.getSetting('rate'), 1);
});

test('白名单内倍速保留', () => {
  const seed = baseDb(5);
  seed.settings.rate = 1.25;
  const { Store } = loadStore(seed);
  assert.equal(Store.getSetting('rate'), 1.25);
});

test('setRate 只接受白名单值', () => {
  const { Store } = loadStore(baseDb(5));
  assert.equal(Store.setRate(3), 1);
  assert.equal(Store.getSetting('rate'), 1);
  assert.equal(Store.setRate(1.75), 1.75);
  assert.equal(Store.getSetting('rate'), 1.75);
  assert.equal(Store.setRate(NaN), 1);
});


test('v5 → v6：补出续播容器与开关，版本号前进', () => {
  const seed = baseDb(5);
  delete seed.settings.rate;
  const { Store } = loadStore(seed);
  assert.equal(plain(Store.db.version), 6);
  assert.deepEqual(plain(Store.db.resume), {});
  assert.equal(Store.getSetting('resume'), true);
});

test('resumeKey 用 bvid:cid 区分分 P，缺 cid 记 0', () => {
  const { Store } = loadStore(baseDb(6));
  assert.equal(Store.resumeKey({ bvid: 'BV1xx411c7mD', cid: 123 }), 'BV1xx411c7mD:123');
  assert.equal(Store.resumeKey({ bvid: 'BV1xx411c7mD', cid: '123' }), 'BV1xx411c7mD:123');
  assert.equal(Store.resumeKey({ bvid: 'BV1xx411c7mD' }), 'BV1xx411c7mD:0');
  assert.equal(Store.resumeKey({ bvid: 'bad' }), '');
  assert.equal(Store.resumeKey(null), '');
});

test('shouldResume 边界：15 秒起、60 秒起算、90% 封顶', () => {
  const { Store } = loadStore(baseDb(6));
  assert.equal(Store.shouldResume(14, 300), false);
  assert.equal(Store.shouldResume(15, 300), true);
  assert.equal(Store.shouldResume(20, 59), false);
  assert.equal(Store.shouldResume(20, 60), true);
  assert.equal(Store.shouldResume(270, 300), true);   // 正好 90%
  assert.equal(Store.shouldResume(271, 300), false);  // 越界
  assert.equal(Store.shouldResume(NaN, 300), false);
});

test('shouldRecord 不记太短与已播完的位置', () => {
  const { Store } = loadStore(baseDb(6));
  assert.equal(Store.shouldRecord(14, 100), false);
  assert.equal(Store.shouldRecord(15, 59), false);
  assert.equal(Store.shouldRecord(15, 60), true);
  assert.equal(Store.shouldRecord(100, 100), false);
});

test('setResume 写入、读取、删除，非法 key 一律拒绝', () => {
  const { Store } = loadStore(baseDb(6));
  const key = 'BV1xx411c7mD:0';
  assert.equal(Store.setResume(key, 30, 120), true);
  assert.deepEqual(plain(Store.getResume(key)).t, 30);
  assert.equal(Store.getResume('BV1xx411c7mD:abc'), null);
  assert.equal(Store.deleteResume(key), true);
  assert.equal(Store.getResume(key), null);
});

test('setResume 最多留 200 条', () => {
  const { Store } = loadStore(baseDb(6));
  for (let i = 0; i < 205; i++) {
    // bvid 固定 10 位：BV + '1' + 9 位 base36
    const bvid = `BV1${i.toString(36).padStart(9, '0')}`;
    Store.setResume(`${bvid}:0`, 20, 100);
  }
  assert.equal(Object.keys(plain(Store.db.resume)).length, 200);
});

test('加载时清掉畸形续播条目', () => {
  const seed = baseDb(6);
  seed.resume = {
    'BV1xx411c7mD:0': { t: 30, dur: 100, at: 1 },
    'BV1xx411c7mD:abc': { t: 30, dur: 100, at: 1 },
    'bad:0': { t: 30, dur: 100, at: 1 },
    'BV1xx411c7mD:1': { t: -5, dur: 100, at: 1 },
    'BV1xx411c7mD:2': { t: 500, dur: 100, at: 1 },
    'BV1xx411c7mD:3': { t: 30, dur: 20, at: 1 },
  };
  const { Store } = loadStore(seed);
  assert.deepEqual(Object.keys(plain(Store.db.resume)), ['BV1xx411c7mD:0']);
});

test('合并导入时续播位置取 at 较新的一条', () => {
  const { Store } = loadStore(baseDb(6));
  const key = 'BV1xx411c7mD:0';
  Store.setResume(key, 30, 100);
  const incoming = baseDb(6);
  incoming.resume = { [key]: { t: 55, dur: 100, at: Date.now() + 1000 } };
  Store.importData(JSON.stringify(incoming), 'merge');
  assert.equal(plain(Store.getResume(key)).t, 55);
});


// ---------- 响度均衡：只测纯函数，音频图在 node 里没有 Web Audio ----------
const LOUDNESS_SRC = fs.readFileSync(path.join(__dirname, '../public/loudness.js'), 'utf8');

function loadLoudness() {
  const ctx = { window: {}, console };
  vm.createContext(ctx);
  vm.runInContext(LOUDNESS_SRC, ctx);
  return ctx.window.Loudness;
}

test('响度均衡：目标增益把 -20 dBFS 拉平，±6 dB 封顶', () => {
  const L = loadLoudness();
  assert.equal(L.targetGainDb(-20), 0, '正好达标不增益');
  assert.equal(L.targetGainDb(-30), 6, '很小声最多提 6 dB');
  assert.equal(L.targetGainDb(-12), -6, '很炸最多压 6 dB');
  assert.equal(L.targetGainDb(-25), 5, '差 5 dB 就提 5');
  assert.equal(L.targetGainDb(NaN), 0, '测不到就按原样放');
});

test('响度均衡：没有 AudioContext 时 attach 返回 false 而不是抛错', () => {
  const L = loadLoudness();
  const fakeAudio = { paused: true, currentTime: 0 };
  assert.equal(L.attach(fakeAudio), false);
  assert.equal(L.isSupported(), false);
  // 失败后再次调用不应反复尝试建图
  assert.equal(L.attach(fakeAudio), false);
});
