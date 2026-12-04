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
// v2 → v3：补 playStats / disliked / settings.feedOrder，并从 history 反推一次初始统计。
const DB_KEY = 'bili-music-desktop-v1';
const SCHEMA_VERSION = 6;
const QUALITY_VALUES = ['auto', 'standard', 'low'];
const FEED_ORDER_VALUES = ['foryou', 'totalrank', 'pubdate', 'click'];
// 倍速只给固定档位：白名单之外的任何值（0.5、"1.5"、null）一律折回 1，
// 免得导入的备份或手改的文件把播放速率带成不可预期的数字。
const RATE_VALUES = [0.75, 1, 1.25, 1.5, 1.75, 2];

// 断点续播：15 秒起记、不到 60 秒的短视频不记、进度过 90% 视为听完。
// 上限 200 条按最后写入时间淘汰，整表约 12 KB。
const RESUME_KEY_RE = /^BV[0-9A-Za-z]{10}:\d+$/;
const RESUME_MIN_SEC = 15;
const RESUME_MIN_DUR = 60;
const RESUME_MAX_RATIO = 0.9;
const RESUME_MAX = 200;

// 与服务端 lib/bili.ts 的 BVID_RE 保持一致。
// 畸形 bvid 一旦进到本地数据，前端拼 CSS 选择器时会抛 SyntaxError，整条渲染链路中断、视图空白。
const BVID_RE = /^BV[0-9A-Za-z]{10}$/;

/**
 * @param {unknown} v
 * @returns {boolean}
 */
function isBvid(v) {
  return typeof v === 'string' && BVID_RE.test(v);
}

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
  playStats: {},
  disliked: [],
  settings: {
    cookie: '',
    // 扫码登录后的资料快照：{ mid, uname, face, vip, vipType }。只用于显示。
    loginUser: null,
    quality: 'auto',
    volume: 0.8,
    loop: 'list',
    feedOrder: 'foryou',
    shuffle: false,
    skin: 'default',
    // 播放速度。只影响本地播放，不影响收听时长的统计口径（按内容秒计）。
    rate: 1,
    // 断点续播：同一首再次播放时接着上次位置。
    resume: true,
    // 响度均衡：逐曲增益 + 软限幅。默认关，免得动用户听惯的声音。
    normalizeLoudness: false,
  },
  // 断点续播位置：key 是「bvid:cid」，见 Store.resumeKey()。
  resume: {},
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

  // v2 → v3：补播放统计与负反馈容器，并从 history 反推一次初始值。
  // 反推只给 playCount=1、listenSec=0：老数据无法区分「听进去」和「点开就走」，
  // 服务端会把它算作无效行为，因此升级后依然走冷启动，直到真的听够几首。
  if (fromVersion < 3) {
    if (!db.playStats || typeof db.playStats !== 'object' || Array.isArray(db.playStats)) db.playStats = {};
    if (!Array.isArray(db.disliked)) db.disliked = [];
    for (const t of Array.isArray(db.history) ? db.history : []) {
      if (!t || !isBvid(t.bvid) || db.playStats[t.bvid]) continue;
      db.playStats[t.bvid] = {
        bvid: t.bvid,
        cid: t.cid || '',
        title: t.title || '',
        author: t.author || '',
        mid: '',
        duration: t.duration || 0,
        playCount: 1,
        listenSec: 0,
        finishCount: 0,
        skipCount: 0,
        manualCount: 0,
        lastPlayedAt: t.playedAt || 0,
      };
    }
  }

  // v3 → v4：settings 增加 shuffle（随机播放）。布尔值由下面合并设置时的兜底处理，
  // 这里不逐条迁移；升版本号是为了让备份文件如实记录数据形状。
  // 以后 schema 有变更，在此按 fromVersion < N 追加分支；不要回头改已有分支

  // v4 → v5：settings 增加 skin（当前皮肤 id），由下面合并设置时的兜底处理。
  // 皮肤可能已被删除，这里不校验是否存在，由页面在加载失败时回落到默认皮肤。

  // v5 → v6：新增断点续播容器 resume，与 settings.resume 开关。
  // 位置数据一律由下面的兜底与清洗处理：空对象、畸形 key、越界数值都会被丢掉，
  // 所以这里只保证容器存在。
  if (!db.resume || typeof db.resume !== 'object' || Array.isArray(db.resume)) db.resume = {};

  if (!Array.isArray(db.albums) || !db.albums.length) db.albums = base.albums;
  if (!Array.isArray(db.liked)) db.liked = [];
  if (!Array.isArray(db.history)) db.history = [];
  if (!Array.isArray(db.savedPlaylists)) db.savedPlaylists = [];
  if (!db.playStats || typeof db.playStats !== 'object' || Array.isArray(db.playStats)) db.playStats = {};
  if (!Array.isArray(db.disliked)) db.disliked = [];
  db.settings = { ...base.settings, ...(db.settings || {}) };
  if (!QUALITY_VALUES.includes(db.settings.quality)) db.settings.quality = 'auto';
  if (!FEED_ORDER_VALUES.includes(db.settings.feedOrder)) db.settings.feedOrder = 'foryou';
  if (typeof db.settings.shuffle !== 'boolean') db.settings.shuffle = false;
  if (typeof db.settings.skin !== 'string' || !db.settings.skin) db.settings.skin = 'default';
  if (typeof db.settings.rate !== 'number' || !RATE_VALUES.includes(db.settings.rate)) db.settings.rate = 1;
  if (typeof db.settings.resume !== 'boolean') db.settings.resume = true;
  if (typeof db.settings.normalizeLoudness !== 'boolean') db.settings.normalizeLoudness = false;
  // 已废弃的两个字段：lastAlbum 只写不读，stats.totalPlayed 累加却不展示。
  // 必须显式删——上面的 { ...base, ...src } 会把旧数据里的残留原样带回来。
  // 走宽松视图：这两个字段已不在 StoreDb 类型里，直接 delete 会被类型检查拦下。
  const loose = /** @type {Record<string, any>} */ (db);
  delete loose.stats;
  delete loose.settings.lastAlbum;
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
/**
 * 按最后写入时间截断到上限。resume 是「最近听过的 200 首」，不是全量账本。
 * @param {{ [key: string]: ResumeEntry }} map
 * @param {number} [limit]
 * @returns {{ [key: string]: ResumeEntry }}
 */
function capResume(map, limit = RESUME_MAX) {
  const keys = Object.keys(map);
  if (keys.length <= limit) return map;
  /** @type {{ [key: string]: ResumeEntry }} */
  const kept = {};
  for (const k of keys.sort((a, b) => (map[b].at || 0) - (map[a].at || 0)).slice(0, limit)) kept[k] = map[k];
  return kept;
}

/**
 * 清洗数据里的畸形 bvid。文件加载与导入都走这里，本地数据因此永远不会带畸形值。
 * @param {StoreDb} target
 * @returns {number} 被丢弃的条目数
 */
function sanitizeDb(target) {
  let dropped = 0;
  /** @param {any} list */
  const keepTracks = (list) => (Array.isArray(list) ? list : []).filter((t) => {
    if (t && isBvid(t.bvid)) return true;
    dropped++;
    return false;
  });
  target.albums = (Array.isArray(target.albums) ? target.albums : []).map((a) => ({
    ...a,
    tracks: keepTracks(a && a.tracks),
  }));
  target.liked = keepTracks(target.liked);
  target.history = keepTracks(target.history);
  target.savedPlaylists = (Array.isArray(target.savedPlaylists) ? target.savedPlaylists : []).filter((p) => {
    if (p && isBvid(p.seedBvid)) return true;
    dropped++;
    return false;
  });
  // playStats 的 key 就是 bvid：畸形 key 会被拼进请求与选择器，必须删。
  const stats = target.playStats && typeof target.playStats === 'object' ? target.playStats : {};
  for (const key of Object.keys(stats)) {
    if (!isBvid(key) || !stats[key]) { delete stats[key]; dropped++; }
  }
  target.playStats = stats;
  target.disliked = (Array.isArray(target.disliked) ? target.disliked : []).filter((b) => {
    if (isBvid(b)) return true;
    dropped++;
    return false;
  });
  // 续播位置：key 会被拼进对象索引，数值会直接赋给 currentTime。
  // 畸形 key、负数、超过总时长的位置一律丢，不容忍半截数据。
  const resume = (target.resume && typeof target.resume === 'object' && !Array.isArray(target.resume))
    ? target.resume : {};
  for (const key of Object.keys(resume)) {
    const e = resume[key];
    if (!RESUME_KEY_RE.test(key) || !e
      || !Number.isFinite(e.t) || !Number.isFinite(e.dur) || !Number.isFinite(e.at)
      || e.t <= 0 || e.dur < RESUME_MIN_DUR || e.t >= e.dur) {
      delete resume[key];
      dropped++;
    }
  }
  target.resume = capResume(resume);
  return dropped;
}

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
  sanitizeDb(db);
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

// 整体替换数据时必须同时换掉模块级 db：saveDB()/flushSave() 读的是它，
// 只改 Store.db 会让写盘写回旧对象（导入功能此前就是这样静默失效的）。
// Store 在下面才声明，函数在调用时已经初始化，不存在暂时性死区问题。
function setDb(next) {
  db = next;
  Store.db = next;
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

/**
 * 合并两份数据：专辑按「id 且同名」或「同名」归并，曲目、喜欢、历史按 bvid 去重取并集，
 * 收藏歌单按 id 取并集。设置与登录凭证一律保留本机（base），只把对方的业务数据并进来。
 * @param {StoreDb} base
 * @param {StoreDb} incoming
 * @returns {StoreDb}
 */
function mergeDb(base, incoming) {
  const albums = base.albums.map((a) => ({ ...a, tracks: [...a.tracks] }));
  for (const inc of incoming.albums) {
    if (!inc || !Array.isArray(inc.tracks)) continue;
    const target = albums.find((a) => a.id === inc.id && a.name === inc.name)
      || albums.find((a) => a.name === inc.name);
    if (target) {
      for (const t of inc.tracks) {
        if (!t || !isBvid(t.bvid)) continue;
        if (!target.tracks.some((x) => x.bvid === t.bvid)) target.tracks.push(normalize(t));
      }
    } else {
      albums.push({
        id: uid(),
        name: inc.name || '导入的专辑',
        tracks: inc.tracks.filter((t) => t && isBvid(t.bvid)).map(normalize),
        createdAt: inc.createdAt || Date.now(),
      });
    }
  }

  /** @param {any[]} a @param {any[]} b */
  const unionByBvid = (a, b) => {
    const seen = new Set(a.map((t) => t.bvid));
    const out = [...a];
    for (const t of b) {
      if (!t || !isBvid(t.bvid) || seen.has(t.bvid)) continue;
      seen.add(t.bvid);
      out.push(t);
    }
    return out;
  };

  const history = unionByBvid(base.history, incoming.history)
    .sort((x, y) => (y.playedAt || 0) - (x.playedAt || 0))
    .slice(0, 500);

  const savedPlaylists = [...base.savedPlaylists];
  const seenPl = new Set(savedPlaylists.map((p) => String(p.id)));
  for (const p of incoming.savedPlaylists) {
    if (!p || !p.id || seenPl.has(String(p.id))) continue;
    seenPl.add(String(p.id));
    savedPlaylists.push(p);
  }

  // 播放统计取较大值而不是相加：同一份备份导入两次，相加会让次数翻倍。
  const playStats = { ...base.playStats };
  for (const [bvid, inc] of Object.entries(incoming.playStats || {})) {
    if (!isBvid(bvid) || !inc) continue;
    const cur = playStats[bvid];
    if (!cur) { playStats[bvid] = { ...inc, bvid }; continue; }
    playStats[bvid] = {
      ...cur,
      // 资料以本机为准（标题、作者、mid 可能更新），计数取较大值
      playCount: Math.max(cur.playCount || 0, inc.playCount || 0),
      listenSec: Math.max(cur.listenSec || 0, inc.listenSec || 0),
      finishCount: Math.max(cur.finishCount || 0, inc.finishCount || 0),
      skipCount: Math.max(cur.skipCount || 0, inc.skipCount || 0),
      manualCount: Math.max(cur.manualCount || 0, inc.manualCount || 0),
      lastPlayedAt: Math.max(cur.lastPlayedAt || 0, inc.lastPlayedAt || 0),
    };
  }

  const disliked = [...new Set([...(base.disliked || []), ...(incoming.disliked || [])])];

  // 续播位置按 at 取较新的一条：同一首在两台设备上都听过，留最近那次的位置。
  const resume = { ...(base.resume || {}) };
  for (const [key, inc] of Object.entries(incoming.resume || {})) {
    if (!RESUME_KEY_RE.test(key) || !inc || !Number.isFinite(inc.t) || !Number.isFinite(inc.at)) continue;
    const cur = resume[key];
    if (!cur || inc.at > cur.at) resume[key] = { t: inc.t, dur: inc.dur, at: inc.at };
  }

  return {
    ...base,
    version: SCHEMA_VERSION,
    albums,
    liked: unionByBvid(base.liked, incoming.liked),
    history,
    savedPlaylists,
    playStats,
    disliked,
    resume,
    // 音质、音量、循环与登录态都保持本机
    settings: { ...base.settings },
  };
}

const Store = {
  db: loadDB(),

  persist() { saveDB(); },

  // 一路送到磁盘：渲染层防抖 + 主进程防抖都清掉。导入前后都要调用 ——
  // 导入前保证备份是最新数据，导入后保证 600ms 的刷新不会读到旧文件。
  flushNow() {
    flushSave();
    if (!useFile || !storeBridge || typeof storeBridge.storeFlush !== 'function') return;
    try { storeBridge.storeFlush(); } catch { /* 主进程会记到 logs/store.log */ }
  },

  // 导入前备份当前数据。只有文件存储能备份；浏览器模式返回空串，由界面提示先手动导出。
  backupNow() {
    if (!useFile || !storeBridge || typeof storeBridge.storeBackup !== 'function') return '';
    try { return storeBridge.storeBackup() || ''; } catch { return ''; }
  },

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
    saveDB();
    return true;
  },

  addToAlbum(albumId, track) {
    if (!isBvid(track && track.bvid)) return false;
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
    if (!isBvid(track && track.bvid)) return false;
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
    if (!isBvid(track && track.bvid)) return;
    const item = { ...normalize(track), playedAt: Date.now() };
    this.db.history = this.db.history.filter((t) => t.bvid !== track.bvid);
    this.db.history.unshift(item);
    if (this.db.history.length > 500) this.db.history.length = 500;
    saveDB();
  },

  clearHistory() {
    this.db.history = [];
    saveDB();
  },

  // ---------- 播放统计（个性化推荐的信号） ----------
  // history 只记「播过什么」，这里记「播得怎么样」。两者分开：history 会被 500 条上限淘汰，
  // 而「常听」需要长期累积。

  /** @param {any} track @returns {PlayStat} */
  ensureStat(track) {
    const bvid = track.bvid;
    let s = this.db.playStats[bvid];
    if (!s) {
      s = {
        bvid,
        cid: track.cid || '',
        title: track.title || '',
        author: track.author || '',
        mid: '',
        duration: track.duration || 0,
        playCount: 0,
        listenSec: 0,
        finishCount: 0,
        skipCount: 0,
        manualCount: 0,
        lastPlayedAt: 0,
      };
      this.db.playStats[bvid] = s;
    }
    return s;
  },

  getPlayStat(bvid) { return this.db.playStats[bvid] || null; },

  /** @param {any} track @param {{ manual?: boolean, mid?: string }} [opts] */
  recordPlay(track, opts = {}) {
    if (!isBvid(track && track.bvid)) return;
    const s = this.ensureStat(track);
    s.playCount += 1;
    if (opts.manual) s.manualCount += 1;
    // 资料跟着最新一次播放刷新：标题、作者、时长可能已经变了。
    if (track.cid) s.cid = track.cid;
    if (track.title) s.title = track.title;
    if (track.author) s.author = track.author;
    if (track.duration) s.duration = track.duration;
    if (opts.mid) s.mid = String(opts.mid);
    s.lastPlayedAt = Date.now();
    saveDB();
  },

  /** @param {string} bvid @param {number} seconds */
  addListen(bvid, seconds) {
    const s = this.db.playStats[bvid];
    const sec = Number(seconds);
    if (!s || !Number.isFinite(sec) || sec <= 0) return;
    s.listenSec += sec;
    saveDB();
  },

  /** @param {string} bvid */
  recordFinish(bvid) {
    const s = this.db.playStats[bvid];
    if (!s) return;
    s.finishCount += 1;
    saveDB();
  },

  /** @param {string} bvid */
  recordSkip(bvid) {
    const s = this.db.playStats[bvid];
    if (!s) return;
    s.skipCount += 1;
    saveDB();
  },

  // ---------- 负反馈 ----------

  isDisliked(bvid) { return this.db.disliked.includes(bvid); },

  /** @param {string} bvid */
  dislike(bvid) {
    if (!isBvid(bvid)) return false;
    if (!this.db.disliked.includes(bvid)) {
      this.db.disliked.unshift(bvid);
      if (this.db.disliked.length > 500) this.db.disliked.length = 500;
      saveDB();
    }
    return true;
  },

  // 汇总成 /api/for-you 需要的信号。只取最近 400 条统计，避免请求体无限增长。
  signals() {
    const liked = new Set(this.db.liked.map((t) => t.bvid));
    const inAlbum = new Set();
    for (const a of this.db.albums) for (const t of a.tracks) inAlbum.add(t.bvid);
    const stats = Object.values(this.db.playStats)
      .sort((x, y) => (y.lastPlayedAt || 0) - (x.lastPlayedAt || 0))
      .slice(0, 400)
      .map((s) => ({ ...s, liked: liked.has(s.bvid), inAlbum: inAlbum.has(s.bvid) }));
    return {
      stats,
      disliked: this.db.disliked.slice(0, 500),
      savedPlaylists: this.db.savedPlaylists.slice(0, 50).map((p) => ({
        seedBvid: p.seedBvid,
        author: p.author || '',
        title: p.title || '',
      })),
    };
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

  // 倍速走白名单校验：非法值不写盘，界面也不会跟着乱。
  /** @param {number} value @returns {number} */
  setRate(value) {
    const v = RATE_VALUES.includes(value) ? value : 1;
    this.db.settings.rate = v;
    saveDB();
    return v;
  },

  // ---------- 断点续播 ----------

  /**
   * 续播键：bvid + cid。分 P 歌单里同一 bvid 的不同 P 必须分开记 ——
   * history/playStats 目前只按 bvid 唯一，这里不能跟着错。
   * @param {any} track
   * @returns {string}
   */
  resumeKey(track) {
    if (!track || !isBvid(track.bvid)) return '';
    const cid = track.cid == null || track.cid === '' ? '0' : String(track.cid).replace(/[^\d]/g, '');
    return `${track.bvid}:${cid || '0'}`;
  },

  /**
   * 这个位置值不值得续播：至少 15 秒、总时长 60 秒以上、没到结尾 90%。
   * @param {number} t
   * @param {number} dur
   * @returns {boolean}
   */
  shouldResume(t, dur) {
    const pos = Number(t);
    const total = Number(dur);
    if (!Number.isFinite(pos) || !Number.isFinite(total)) return false;
    if (total < RESUME_MIN_DUR || pos < RESUME_MIN_SEC) return false;
    return pos <= total * RESUME_MAX_RATIO;
  },

  /**
   * 这个位置值不值得写盘。
   * @param {number} t
   * @param {number} dur
   * @returns {boolean}
   */
  shouldRecord(t, dur) {
    const pos = Number(t);
    const total = Number(dur);
    if (!Number.isFinite(pos) || !Number.isFinite(total)) return false;
    return total >= RESUME_MIN_DUR && pos >= RESUME_MIN_SEC && pos < total;
  },

  /** @param {string} key @returns {ResumeEntry | null} */
  getResume(key) {
    if (!RESUME_KEY_RE.test(key)) return null;
    return this.db.resume[key] || null;
  },

  /**
   * 写一个续播位置。超出上限按最后写入时间淘汰。
   * @param {string} key @param {number} t @param {number} dur
   * @returns {boolean}
   */
  setResume(key, t, dur) {
    if (!RESUME_KEY_RE.test(key) || !this.shouldRecord(t, dur)) return false;
    this.db.resume[key] = { t: Math.floor(Number(t)), dur: Math.floor(Number(dur)), at: Date.now() };
    this.db.resume = capResume(this.db.resume);
    saveDB();
    return true;
  },

  /** @param {string} key */
  deleteResume(key) {
    if (!RESUME_KEY_RE.test(key)) return false;
    if (!this.db.resume[key]) return false;
    delete this.db.resume[key];
    saveDB();
    return true;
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

  // mode: 'replace' 整体覆盖（默认）；'merge' 与本机数据合并，只并入业务数据。
  // 返回 { ok, dropped }：dropped 是因 bvid 格式不合法被丢弃的条目数，界面要如实告诉用户。
  importData(json, mode = 'replace') {
    const raw = JSON.parse(json);
    // 先验原始结构再迁移：migrate() 会用默认值把 albums 补齐，
    // 补完再校验就永远不成立——导入一份不是听潮备份的 JSON（例如 {}）会把本地数据清空。
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.albums)) {
      throw new Error('文件格式不正确');
    }
    const parsed = migrate(raw);
    const dropped = sanitizeDb(parsed);
    const base = db || defaultDB();
    if (mode === 'merge') {
      setDb(mergeDb(base, parsed));
    } else {
      parsed.settings.cookie = base.settings.cookie;
      parsed.settings.loginUser = base.settings.loginUser;
      setDb(parsed);
    }
    saveDB();
    return { ok: true, dropped };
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
