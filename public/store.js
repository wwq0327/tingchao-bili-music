'use strict';

// @ts-check

// 数据层。介质有两套：
//   Electron 内：经 preload 桥接写 <userData>/library.json（业务数据）与 credentials.json（凭证）
//   浏览器内：退回 localStorage
// 之所以要搬家：页面地址是 http://127.0.0.1:<随机端口>，localStorage 按 origin 隔离，
// 端口一变就是一座空库。文件存储与地址无关，重启、换启动方式都不影响。
//
// key 不变，靠 version 字段做迁移：
// v1（无 version）→ v2：补 savedPlaylists，音质枚举 normal/high 折叠为 auto。
const DB_KEY = 'bili-music-desktop-v1';
const SCHEMA_VERSION = 2;
const QUALITY_VALUES = ['auto', 'standard', 'low'];

// 存储桥：只有 Electron 主页面的 preload 会提供，托盘弹窗没有。
// 变量名不能叫 bridge：app.js 顶层已有同名 const，两个普通脚本共享全局词法环境，
// 重复声明会让后加载的那个脚本整个不执行。
const storeBridge = (window.tingchao && typeof window.tingchao.storeLoad === 'function') ? window.tingchao : null;
const useFile = Boolean(storeBridge);

/** @returns {StoreDb} */
const defaultDB = () => ({
  version: SCHEMA_VERSION,
  albums: [
    { id: 'default', name: '默认歌单', tracks: [], createdAt: Date.now() },
  ],
  liked: [],
  history: [],
  savedPlaylists: [],
  settings: {
    cookie: '',
    // 扫码登录后的资料快照：{ mid, uname, face, vip, vipType }。只用于显示。
    loginUser: null,
    quality: 'auto',
    volume: 0.8,
    loop: 'list',
    lastAlbum: 'default',
  },
  stats: { totalPlayed: 0 },
});

/**
 * @param {unknown} input
 * @returns {StoreDb}
 */
function migrate(input) {
  const base = defaultDB();
  const src = /** @type {Record<string, any>} */ ((input && typeof input === 'object' && !Array.isArray(input)) ? input : {});
  const fromVersion = Number(src.version) || 1;
  const db = { ...base, ...src };

  // v1 → v2：补 savedPlaylists 容器，音质枚举由下面的统一兜底折叠为 auto
  if (fromVersion < 2 && !Array.isArray(db.savedPlaylists)) db.savedPlaylists = [];

  // 以后 schema 有变更，在此按 fromVersion < N 追加分支；不要回头改已有分支

  if (!Array.isArray(db.albums) || !db.albums.length) db.albums = base.albums;
  if (!Array.isArray(db.liked)) db.liked = [];
  if (!Array.isArray(db.history)) db.history = [];
  if (!Array.isArray(db.savedPlaylists)) db.savedPlaylists = [];
  if (!db.stats || typeof db.stats !== 'object') db.stats = { ...base.stats };
  db.settings = { ...base.settings, ...(db.settings || {}) };
  if (!QUALITY_VALUES.includes(db.settings.quality)) db.settings.quality = 'auto';
  db.version = SCHEMA_VERSION;
  return db;
}

/** @type {StoreDb | null} */
let db = null;
/** @type {number | null} */
let saveTimer = null;
let savePending = false;

/** @returns {StoreDb | null} */
function readFromFile() {
  if (!useFile || !storeBridge) return null;
  try {
    const res = storeBridge.storeLoad();
    if (res && res.db && typeof res.db === 'object') return res.db;
  } catch { /* 读失败就回退 localStorage */ }
  return null;
}

/** @returns {any} */
function readFromLocalStorage() {
  try {
    const text = localStorage.getItem(DB_KEY);
    return text ? JSON.parse(text) : null;
  } catch { return null; }
}

/** @returns {StoreDb} */
function loadDB() {
  if (db) return db;
  let source = 'file';
  let raw = readFromFile();
  if (!raw) {
    raw = readFromLocalStorage();
    // 有旧数据就顺手搬到文件；两边都空也要落盘一次，让数据位置立即可见
    source = raw ? 'localStorage' : 'empty';
  }
  db = migrate(raw);
  if (useFile && source !== 'file') pendingWrite();
  return db;
}

function flushSave() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  const snapshot = db;
  if (!savePending || !snapshot || !storeBridge) return;
  savePending = false;
  try { storeBridge.storeSave(snapshot); } catch { /* 主进程会记到 logs/store.log */ }
}

// 渲染层防抖：拖动音量时每次 input 都会调 saveDB，不能每次都跨进程传整份数据
function pendingWrite() {
  if (!useFile || !storeBridge) {
    try { localStorage.setItem(DB_KEY, JSON.stringify(db)); } catch { /* 配额满时放弃 */ }
    return;
  }
  savePending = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushSave();
  }, 300);
}

function saveDB() {
  if (!db) return;
  pendingWrite();
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

/**
 * @param {any} track
 * @returns {Track}
 */
function normalize(track) {
  return {
    bvid: track.bvid || '',
    cid: track.cid || '',
    title: track.title || '未命名',
    author: track.author || '',
    pic: track.pic || '',
    duration: track.duration || 0,
  };
}

const Store = {
  db: loadDB(),

  persist() { saveDB(); },

  // 数据文件所在目录；浏览器模式下为空。设置页用来展示「数据位置」
  dataDir() {
    if (!useFile || !storeBridge) return '';
    try { return storeBridge.storePath() || ''; } catch { return ''; }
  },

  // ---------- 专辑（单曲集合） ----------

  getAlbums() { return this.db.albums; },

  getAlbum(id) { return this.db.albums.find((a) => a.id === id); },

  createAlbum(name) {
    const album = { id: uid(), name: name || '新建专辑', tracks: [], createdAt: Date.now() };
    this.db.albums.push(album);
    saveDB();
    return album;
  },

  renameAlbum(id, name) {
    const album = this.getAlbum(id);
    if (album) { album.name = name; saveDB(); }
  },

  deleteAlbum(id) {
    if (id === 'default') return false;
    this.db.albums = this.db.albums.filter((a) => a.id !== id);
    if (this.db.settings.lastAlbum === id) this.db.settings.lastAlbum = 'default';
    saveDB();
    return true;
  },

  addToAlbum(albumId, track) {
    const album = this.getAlbum(albumId);
    if (!album) return false;
    if (album.tracks.some((t) => t.bvid === track.bvid)) return false;
    album.tracks.push(normalize(track));
    saveDB();
    return true;
  },

  removeFromAlbum(albumId, bvid) {
    const album = this.getAlbum(albumId);
    if (!album) return false;
    album.tracks = album.tracks.filter((t) => t.bvid !== bvid);
    saveDB();
    return true;
  },

  isInAlbum(albumId, bvid) {
    const album = this.getAlbum(albumId);
    return album ? album.tracks.some((t) => t.bvid === bvid) : false;
  },

  // ---------- 喜欢 ----------

  getLiked() { return this.db.liked; },

  isLiked(bvid) { return this.db.liked.some((t) => t.bvid === bvid); },

  toggleLike(track) {
    if (this.isLiked(track.bvid)) {
      this.db.liked = this.db.liked.filter((t) => t.bvid !== track.bvid);
      saveDB();
      return false;
    }
    this.db.liked.unshift(normalize(track));
    saveDB();
    return true;
  },

  // ---------- 历史 ----------

  getHistory() { return this.db.history; },

  addHistory(track) {
    const item = { ...normalize(track), playedAt: Date.now() };
    this.db.history = this.db.history.filter((t) => t.bvid !== track.bvid);
    this.db.history.unshift(item);
    if (this.db.history.length > 500) this.db.history.length = 500;
    this.db.stats.totalPlayed = (this.db.stats.totalPlayed || 0) + 1;
    saveDB();
  },

  clearHistory() {
    this.db.history = [];
    saveDB();
  },

  // ---------- 歌单收藏（存 ID + 快照，不存几百个 BV 号） ----------

  getSavedPlaylists() { return this.db.savedPlaylists; },

  isPlaylistSaved(id) { return this.db.savedPlaylists.some((p) => String(p.id) === String(id)); },

  toggleSavedPlaylist(p) {
    if (!p || !p.id) return false;
    if (this.isPlaylistSaved(p.id)) {
      this.db.savedPlaylists = this.db.savedPlaylists.filter((x) => x.id !== p.id);
      saveDB();
      return false;
    }
    this.db.savedPlaylists.unshift({
      id: String(p.id),
      kind: p.kind || 'season',
      seedBvid: p.seedBvid || '',
      title: p.title || '未命名歌单',
      cover: p.cover || '',
      author: p.author || '',
      epCount: p.epCount || 0,
      savedAt: Date.now(),
    });
    saveDB();
    return true;
  },

  // ---------- 设置 ----------

  getSetting(key) { return this.db.settings[key]; },

  setSetting(key, value) {
    this.db.settings[key] = value;
    saveDB();
  },

  // ---------- 导入导出 ----------

  // 登录凭证不进备份文件：SESSDATA 等同于账号登录态，备份一旦分享出去就是事故。
  // 导入时保留本机现有登录态（登录属于设备，不属于数据），文件里带的凭证一律丢弃。
  exportData() {
    const copy = JSON.parse(JSON.stringify(this.db));
    copy.settings.cookie = '';
    copy.settings.loginUser = null;
    return JSON.stringify(copy, null, 2);
  },

  importData(json) {
    const parsed = migrate(JSON.parse(json));
    if (!parsed.albums || !Array.isArray(parsed.albums)) throw new Error('文件格式不正确');
    parsed.settings.cookie = this.db.settings.cookie;
    parsed.settings.loginUser = this.db.settings.loginUser;
    this.db = parsed;
    saveDB();
    return true;
  },

  // ---------- 本地检索 ----------

  searchInLibrary(keyword) {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return [];
    const all = new Map();
    for (const album of this.db.albums) {
      for (const t of album.tracks) all.set(t.bvid, t);
    }
    for (const t of this.db.liked) all.set(t.bvid, t);
    for (const t of this.db.history) all.set(t.bvid, t);
    return [...all.values()].filter((t) =>
      t.title.toLowerCase().includes(kw) || (t.author || '').toLowerCase().includes(kw)
    );
  },
};

// 页面卸载前把防抖窗口内的改动送出去
if (useFile) window.addEventListener('beforeunload', flushSave);

window.Store = Store;
