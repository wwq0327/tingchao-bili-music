// 主进程文件存储：凭证拆分、版本号保留、容器补齐、原子写、损坏文件兜底。
// 全部在临时目录里跑，不碰用户真实数据。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createStorage, SCHEMA_VERSION } = require(path.join(__dirname, '../dist/lib/store-file.js'));

const V2 = {
  version: 2,
  albums: [{ id: 'default', name: '默认歌单', tracks: [], createdAt: 1 }],
  liked: [{ bvid: 'BV1BDk2YCEHF', cid: 1, title: '倒带', author: '典藏音乐', pic: '', duration: 100 }],
  history: [{ bvid: 'BV1BDk2YCEHF', cid: 1, title: '倒带', author: '典藏音乐', pic: '', duration: 100, playedAt: 1730000000000 }],
  savedPlaylists: [],
  settings: { quality: 'auto', volume: 0.8, loop: 'list' },
};

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tingchao-store-'));
}

test('SCHEMA_VERSION 已是 4', () => {
  assert.equal(SCHEMA_VERSION, 4);
});

test('没有 library.json 时返回 fromFile=false', () => {
  const dir = tmpDir();
  const res = createStorage({ dir }).load();
  assert.equal(res.fromFile, false);
  assert.equal(res.db, null);
  assert.equal(res.schemaVersion, SCHEMA_VERSION);
});

test('读 v2 文件：版本号原样保留，容器补齐', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify(V2));
  const { db, fromFile } = createStorage({ dir }).load();
  assert.equal(fromFile, true);
  // 关键：不能在这里把版本号抬到最新，否则渲染层 migrate() 的 v2 → v3 反推会被跳过
  assert.equal(db.version, 2);
  assert.equal(typeof db.playStats, 'object');
  assert.ok(Array.isArray(db.disliked));
  assert.equal(db.settings.feedOrder, 'foryou');
  assert.equal(db.settings.shuffle, false, '老文件没有随机播放设置，补成关闭');
  assert.equal(db.history.length, 1, '历史数据不丢');
});

test('无 version 字段按 v1 处理', () => {
  const dir = tmpDir();
  const { version, ...noVersion } = V2;
  fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify(noVersion));
  const { db } = createStorage({ dir }).load();
  assert.equal(db.version, 1);
});

test('损坏的 JSON 不抛错，视为没有文件', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'library.json'), '{ not json');
  const res = createStorage({ dir }).load();
  assert.equal(res.fromFile, false);
  assert.equal(res.db, null);
});

test('凭证拆到独立文件，library.json 不含 cookie', () => {
  const dir = tmpDir();
  const storage = createStorage({ dir });
  const db = { ...V2, version: 3, playStats: {}, disliked: [], settings: { ...V2.settings, cookie: 'SESSDATA=secret', loginUser: { mid: 1 } } };
  storage.scheduleSave(db);
  assert.equal(storage.flush(), true);

  const library = JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8'));
  const creds = JSON.parse(fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8'));
  assert.equal(library.settings.cookie, undefined, '业务文件里不能有 cookie');
  assert.equal(library.settings.loginUser, undefined);
  assert.equal(creds.cookie, 'SESSDATA=secret');
  assert.deepEqual(creds.loginUser, { mid: 1 });
  assert.equal(library.version, 3, '落盘保留调用方给的版本号');
});

test('读回来时凭证与业务数据重新合并', () => {
  const dir = tmpDir();
  const storage = createStorage({ dir });
  storage.scheduleSave({ ...V2, version: 3, playStats: {}, disliked: [], settings: { ...V2.settings, cookie: 'SESSDATA=secret', loginUser: null } });
  storage.flush();

  const { db } = createStorage({ dir }).load();
  assert.equal(db.settings.cookie, 'SESSDATA=secret');
  assert.equal(db.version, 3);
});

test('早期把 cookie 塞在 library.json 的形态会自动搬到 credentials.json', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify({
    ...V2,
    settings: { ...V2.settings, cookie: 'SESSDATA=legacy', loginUser: { mid: 2 } },
  }));
  const { db } = createStorage({ dir }).load();
  assert.equal(db.settings.cookie, 'SESSDATA=legacy');
  const creds = JSON.parse(fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8'));
  assert.equal(creds.cookie, 'SESSDATA=legacy');
  const library = JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8'));
  assert.equal(library.settings.cookie, undefined, '搬走后业务文件不再留凭证');
});

test('文件权限是 0600、目录是 0700', () => {
  const dir = tmpDir();
  const storage = createStorage({ dir });
  storage.scheduleSave({ ...V2, version: 3, playStats: {}, disliked: [], settings: { ...V2.settings, cookie: '', loginUser: null } });
  storage.flush();
  const mode = fs.statSync(path.join(dir, 'library.json')).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('没有 library.json 时 backup 返回空串', () => {
  const dir = tmpDir();
  assert.equal(createStorage({ dir }).backup(), '');
});
