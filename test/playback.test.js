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
