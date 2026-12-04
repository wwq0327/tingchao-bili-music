// 前端数据层 public/store.js：用 vm 模拟浏览器环境（无 Electron 桥 → 走 localStorage）。
// 覆盖 schema 迁移（到 v4）、播放埋点、导入导出不含凭证、畸形数据清洗。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const STORE_SRC = fs.readFileSync(path.join(__dirname, '../public/store.js'), 'utf8');
const DB_KEY = 'bili-music-desktop-v1';

// store.js 跑在独立的 vm realm 里，对象原型与这里不同，deepStrictEqual 会因原型不同而失败。
// 统一先过一遍 JSON 再比较。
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

const V2 = {
  version: 2,
  albums: [{ id: 'default', name: '默认歌单', tracks: [], createdAt: 1 }],
  liked: [{ bvid: 'BV1BDk2YCEHF', cid: 1, title: '倒带', author: '典藏音乐', pic: '', duration: 100 }],
  history: [{ bvid: 'BV1BDk2YCEHF', cid: 1, title: '倒带', author: '典藏音乐', pic: '', duration: 100, playedAt: 1730000000000 }],
  savedPlaylists: [],
  settings: { quality: 'auto', volume: 0.8, loop: 'list', cookie: '', loginUser: null },
};

test('空库初始化为 schema v6', () => {
  const { Store } = loadStore(null);
  assert.equal(Store.db.version, 6);
  assert.equal(Store.getSetting('rate'), 1);
  assert.equal(Store.getSetting('resume'), true);
  assert.deepEqual(plain(Store.db.resume), {});
  assert.equal(Store.getSetting('shuffle'), false);
  assert.equal(Store.getSetting('skin'), 'default');
  assert.deepEqual(plain(Store.db.playStats), {});
  assert.deepEqual(plain(Store.db.disliked), []);
  assert.equal(Store.getSetting('feedOrder'), 'foryou');
  assert.equal(Store.getSetting('quality'), 'auto');
});

test('v2 → v3：从 history 反推播放统计，但不计入有效行为', () => {
  const { Store } = loadStore(V2);
  assert.equal(Store.db.version, 6);
  const s = Store.getPlayStat('BV1BDk2YCEHF');
  assert.ok(s, '反推出条目');
  assert.equal(s.playCount, 1);
  assert.equal(s.listenSec, 0, '老数据无法区分听没听进去');
  assert.equal(s.mid, '', '老数据没有 mid');
});

test('v1（无 version）也能迁移到 v6', () => {
  const { version, ...v1 } = V2;
  const { Store } = loadStore(v1);
  assert.equal(Store.db.version, 6);
  assert.ok(Array.isArray(Store.db.savedPlaylists));
  assert.equal(Store.getPlayStat('BV1BDk2YCEHF').playCount, 1);
});

test('非法设置值被兜底', () => {
  const { Store } = loadStore({ ...V2, settings: { ...V2.settings, quality: 'high', feedOrder: 'random' } });
  assert.equal(Store.getSetting('quality'), 'auto', 'normal/high 折叠为 auto');
  assert.equal(Store.getSetting('feedOrder'), 'foryou');
});

test('播放埋点：次数、主动点播、收听时长、完播、跳过、mid', () => {
  const { Store } = loadStore(null);
  const track = { bvid: 'BV1BDk2YCEHF', cid: 1, title: '倒带', author: '典藏音乐', pic: '', duration: 100 };

  Store.recordPlay(track, { manual: true, mid: '387522518' });
  let s = Store.getPlayStat('BV1BDk2YCEHF');
  assert.equal(s.playCount, 1);
  assert.equal(s.manualCount, 1);
  assert.equal(s.mid, '387522518');

  Store.recordPlay(track, { manual: false, mid: '387522518' });
  s = Store.getPlayStat('BV1BDk2YCEHF');
  assert.equal(s.playCount, 2);
  assert.equal(s.manualCount, 1, '列表顺播不计入主动点播');

  Store.addListen('BV1BDk2YCEHF', 30);
  Store.addListen('BV1BDk2YCEHF', -5);
  Store.addListen('BV1BDk2YCEHF', 'abc');
  Store.addListen('BV1BDk2YCEHF', 0);
  assert.equal(Store.getPlayStat('BV1BDk2YCEHF').listenSec, 30, '只累加正数');

  Store.recordFinish('BV1BDk2YCEHF');
  Store.recordSkip('BV1BDk2YCEHF');
  s = Store.getPlayStat('BV1BDk2YCEHF');
  assert.equal(s.finishCount, 1);
  assert.equal(s.skipCount, 1);

  // 未知 bvid 不抛错也不建条目
  Store.addListen('BV1BDk2YCEHz', 10);
  Store.recordFinish('BV1BDk2YCEHz');
  assert.equal(Store.getPlayStat('BV1BDk2YCEHz'), null);
  assert.equal(Store.recordPlay({ bvid: 'bad' }), undefined);
});

test('signals 汇总统计、喜欢与专辑标记、负反馈', () => {
  const { Store } = loadStore(null);
  const a = { bvid: 'BV1BDk2YCEHF', cid: 1, title: '倒带', author: '典藏音乐', pic: '', duration: 100 };
  const b = { bvid: 'BV1q4FTeBEMj', cid: 2, title: '周杰伦', author: '典藏音乐', pic: '', duration: 200 };
  Store.recordPlay(a, { manual: true, mid: '387522518' });
  Store.recordPlay(b, { manual: false, mid: '387522518' });
  Store.toggleLike(a);
  Store.addToAlbum('default', b);
  Store.dislike('BV13QkvzCENg');

  const sig = Store.signals();
  assert.equal(sig.stats.length, 2);
  assert.equal(sig.stats.find((x) => x.bvid === a.bvid).liked, true);
  assert.equal(sig.stats.find((x) => x.bvid === b.bvid).inAlbum, true);
  assert.deepEqual(plain(sig.disliked), ['BV13QkvzCENg']);
  assert.equal(Store.isDisliked('BV13QkvzCENg'), true);
  assert.equal(Store.isDisliked('BV1BDk2YCEHF'), false);
});

test('导出不含登录凭证，但含播放统计与负反馈', () => {
  const { Store } = loadStore(null);
  Store.setSetting('cookie', 'SESSDATA=secret');
  Store.setSetting('loginUser', { mid: 1, uname: 'x' });
  Store.recordPlay({ bvid: 'BV1BDk2YCEHF', cid: 1, title: 't', author: 'a', pic: '', duration: 1 }, { manual: true, mid: '1' });
  Store.dislike('BV13QkvzCENg');

  const data = JSON.parse(Store.exportData());
  assert.equal(data.settings.cookie, '');
  assert.equal(data.settings.loginUser, null);
  assert.ok(data.playStats['BV1BDk2YCEHF']);
  assert.deepEqual(data.disliked, ['BV13QkvzCENg']);
  assert.ok(!Store.exportData().includes('secret'));
});

test('覆盖导入保留本机凭证', () => {
  const { Store } = loadStore(null);
  Store.setSetting('cookie', 'SESSDATA=mine');
  const incoming = { ...V2, version: 3, playStats: {}, disliked: [], settings: { ...V2.settings, cookie: 'SESSDATA=theirs', loginUser: { mid: 9 } } };
  Store.importData(JSON.stringify(incoming), 'replace');
  assert.equal(Store.getSetting('cookie'), 'SESSDATA=mine', '登录属于设备，不属于数据');
});

test('合并导入：播放统计取较大值而非相加，负反馈取并集', () => {
  const { Store } = loadStore(null);
  const track = { bvid: 'BV1BDk2YCEHF', cid: 1, title: 't', author: 'a', pic: '', duration: 1 };
  Store.recordPlay(track, { manual: true, mid: '1' });
  Store.recordPlay(track, { manual: true, mid: '1' });
  Store.dislike('BV13QkvzCENg');

  const incoming = JSON.parse(Store.exportData());
  incoming.playStats['BV1BDk2YCEHF'].playCount = 99;
  incoming.playStats['BV1BDk2YCEHF'].listenSec = 500;
  incoming.disliked = ['BV1q4FTeBEMj'];
  Store.importData(JSON.stringify(incoming), 'merge');

  const s = Store.getPlayStat('BV1BDk2YCEHF');
  assert.equal(s.playCount, 99, '取较大值，相加会让同一份备份导入两次翻倍');
  assert.equal(s.listenSec, 500);
  assert.equal(Store.isDisliked('BV13QkvzCENg'), true);
  assert.equal(Store.isDisliked('BV1q4FTeBEMj'), true);
});

test('畸形 bvid 被清洗并如实计数', () => {
  const { Store } = loadStore(null);
  const dirty = {
    ...V2,
    version: 3,
    playStats: { 'bad-key': { bvid: 'bad-key', playCount: 1 } },
    disliked: ['also-bad'],
    history: [{ bvid: 'not-a-bvid', title: 'x' }],
    savedPlaylists: [{ id: '1', seedBvid: 'nope' }],
    settings: { ...V2.settings },
  };
  const res = Store.importData(JSON.stringify(dirty), 'replace');
  assert.ok(res.dropped >= 4, `应丢弃至少 4 条，实际 ${res.dropped}`);
  assert.equal(Store.getPlayStat('bad-key'), null);
  assert.equal(Store.isDisliked('also-bad'), false);
  assert.equal(Store.db.history.length, 0);
  assert.equal(Store.db.savedPlaylists.length, 0);
});

test('导入非 JSON 或缺专辑数据时报错而不是静默清空', () => {
  const { Store } = loadStore(null);
  assert.throws(() => Store.importData('not json'), /./);
  assert.throws(() => Store.importData(JSON.stringify({ version: 3 })), /文件格式不正确/);
  assert.equal(Store.db.version, 6, '报错后本地数据不变');
});

test('历史保持 500 条上限且按最近播放排序', () => {
  const { Store } = loadStore(null);
  for (let i = 0; i < 520; i += 1) {
    Store.addHistory({ bvid: 'BV' + String(i).padStart(10, 'a').slice(-10), cid: i, title: `t${i}`, author: 'a', pic: '', duration: 1 });
  }
  const history = Store.getHistory();
  assert.equal(history.length, 500);
  assert.ok(history[0].playedAt >= history[history.length - 1].playedAt);
});

test('addHistory 按 bvid 去重，只留最近一次', () => {
  const { Store } = loadStore(null);
  const t = { bvid: 'BV1BDk2YCEHF', cid: 1, title: '倒带', author: 'a', pic: '', duration: 1 };
  Store.addHistory(t);
  Store.addHistory({ ...t, title: '倒带（新版）' });
  const history = Store.getHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].title, '倒带（新版）');
});

test('v3 → v4：补随机播放设置，非布尔值一律当作关闭', () => {
  const v3 = { ...V2, version: 3, playStats: {}, disliked: [] };
  const a = loadStore(v3).Store;
  assert.equal(a.db.version, 6);
  assert.equal(a.getSetting('shuffle'), false);

  const bad = { ...v3, version: 4, settings: { ...V2.settings, shuffle: 'yes' } };
  assert.equal(loadStore(bad).Store.getSetting('shuffle'), false, '字符串不被当成开启');

  const on = { ...v3, version: 4, settings: { ...V2.settings, shuffle: true } };
  assert.equal(loadStore(on).Store.getSetting('shuffle'), true, '已有的开启状态保留');
});

test('v4 → v5：补当前皮肤，非法值回落到 default，已有选择保留', () => {
  const v4 = { ...V2, version: 4, playStats: {}, disliked: [], settings: { ...V2.settings, shuffle: false } };
  assert.equal(loadStore(v4).Store.getSetting('skin'), 'default', '没有 skin 字段时为默认');
  const bad = { ...v4, settings: { ...v4.settings, skin: 7 } };
  assert.equal(loadStore(bad).Store.getSetting('skin'), 'default', '非字符串回落到默认');
  const on = { ...v4, settings: { ...v4.settings, skin: 'xuanzhi' } };
  assert.equal(loadStore(on).Store.getSetting('skin'), 'xuanzhi', '已有的选择保留；皮肤是否存在由页面加载时判断');
  assert.equal(loadStore(on).Store.db.version, 6);
});
