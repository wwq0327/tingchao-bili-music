'use strict';

// @ts-check

// 用户数据落盘层。
//
// 解决的问题：原先数据存在 localStorage，而页面地址是 http://127.0.0.1:<随机端口>，
// 端口每次启动都变，origin 随之变化，localStorage 按 origin 隔离 —— 每次启动都是一座空库。
// 现在数据落到 <userData>/ 下的普通文件，与页面地址彻底解耦。
//
// 文件划分：
//   library.json      歌单、喜欢、历史、统计、非敏感设置
//   credentials.json  登录凭证与用户资料快照
//   logs/store.log    落盘异常记录
// 凭证单独成文件，导出备份天然不含登录态。

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA_VERSION = 2;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const SAVE_DEBOUNCE_MS = 300;
const LOG_MAX_BYTES = 256 * 1024;

const defaultSettings = () => ({
  quality: 'auto',
  volume: 0.8,
  loop: 'list',
  lastAlbum: 'default',
});

const defaultLibrary = () => ({
  version: SCHEMA_VERSION,
  albums: [{ id: 'default', name: '默认歌单', tracks: [], createdAt: Date.now() }],
  liked: [],
  history: [],
  savedPlaylists: [],
  settings: defaultSettings(),
  stats: { totalPlayed: 0 },
});

const defaultCredentials = () => ({ cookie: '', loginUser: null });

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} file
 * @returns {any}
 */
function readJsonFile(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isPlainObject(data) ? data : null;
  } catch {
    // 不存在、损坏、无权限都走这里；调用方据此判断是否需要迁移
    return null;
  }
}

// 原子写：先写临时文件并 fsync，再 rename 覆盖。断电时要么是旧文件，要么是新文件。
/**
 * @param {string} file
 * @param {unknown} data
 */
function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', FILE_MODE);
    fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* 已关闭 */ }
    }
  }
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, FILE_MODE); } catch { /* 某些文件系统不支持 */ }
  // 目录项也落一次盘，避免 rename 本身丢失
  try {
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dirFd); } catch { /* 目录 fsync 非所有平台可用 */ }
    finally { fs.closeSync(dirFd); }
  } catch { /* 忽略 */ }
}

/** @param {{ dir: string }} options */
function createStorage(options) {
  const { dir } = options;
  const libraryPath = path.join(dir, 'library.json');
  const credentialsPath = path.join(dir, 'credentials.json');
  const logPath = path.join(dir, 'logs', 'store.log');

  let pendingDb = null;
  let timer = null;

  function ensureDir() {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: DIR_MODE });
  }

  function logError(context, err) {
    try {
      ensureDir();
      try {
        const st = fs.statSync(logPath);
        if (st.size > LOG_MAX_BYTES) fs.truncateSync(logPath, 0);
      } catch { /* 首次写入 */ }
      const line = `[${new Date().toISOString()}] ${context}: ${err && err.message ? err.message : err}\n`;
      fs.appendFileSync(logPath, line, { mode: FILE_MODE });
    } catch { /* 日志失败不能再抛 */ }
    console.error(`[store] ${context}: ${err && err.message ? err.message : err}`);
  }

  // 内存对象里凭证和业务数据是在一起的（上层 API 保持不变），落盘时才拆开
  /**
   * @param {StoreDb} db
   * @returns {{ library: StoreDb, credentials: StoreCredentials }}
   */
  function splitDb(db) {
    const source = isPlainObject(db) ? db : {};
    const library = { ...source };
    const settings = isPlainObject(source.settings) ? { ...source.settings } : {};
    const credentials = {
      cookie: typeof settings.cookie === 'string' ? settings.cookie : '',
      loginUser: isPlainObject(settings.loginUser) ? settings.loginUser : null,
    };
    delete settings.cookie;
    delete settings.loginUser;
    library.settings = settings;
    library.version = SCHEMA_VERSION;
    return { library, credentials };
  }

  /**
   * @param {Partial<StoreDb> | null | undefined} library
   * @param {Partial<StoreCredentials> | null | undefined} credentials
   * @returns {StoreDb}
   */
  function mergeCredentials(library, credentials) {
    const merged = { ...defaultLibrary(), ...library };
    merged.settings = {
      ...defaultSettings(),
      ...(isPlainObject(library.settings) ? library.settings : {}),
      cookie: typeof credentials.cookie === 'string' ? credentials.cookie : '',
      loginUser: isPlainObject(credentials.loginUser) ? credentials.loginUser : null,
    };
    if (!Array.isArray(merged.albums) || !merged.albums.length) merged.albums = defaultLibrary().albums;
    if (!Array.isArray(merged.liked)) merged.liked = [];
    if (!Array.isArray(merged.history)) merged.history = [];
    if (!Array.isArray(merged.savedPlaylists)) merged.savedPlaylists = [];
    if (!isPlainObject(merged.stats)) merged.stats = { totalPlayed: 0 };
    merged.version = SCHEMA_VERSION;
    return merged;
  }

  /** @param {StoreDb} db */
  function writeNow(db) {
    const { library, credentials } = splitDb(db);
    ensureDir();
    writeJsonAtomic(libraryPath, library);
    writeJsonAtomic(credentialsPath, credentials);
  }

  return {
    dir,
    paths: { library: libraryPath, credentials: credentialsPath, log: logPath },
    schemaVersion: SCHEMA_VERSION,

    // 同步读取，供 preload 的同步 IPC 调用。文件不存在时返回 fromFile=false，由渲染层做首次迁移。
    /** @returns {StoreLoadResult} */
    load() {
      ensureDir();
      const libraryRaw = readJsonFile(libraryPath);
      if (!libraryRaw) {
        return { db: null, fromFile: false, dir, paths: this.paths, schemaVersion: SCHEMA_VERSION };
      }
      const credentialsRaw = readJsonFile(credentialsPath);
      let credentials = credentialsRaw || defaultCredentials();
      let needsRewrite = false;

      // 兼容早期把 cookie 塞在 library.json 里的形态：读出来，顺手搬到 credentials.json
      if (!credentialsRaw) {
        const legacySettings = isPlainObject(libraryRaw.settings) ? libraryRaw.settings : {};
        const legacyCookie = typeof legacySettings.cookie === 'string' ? legacySettings.cookie : '';
        const legacyUser = isPlainObject(legacySettings.loginUser) ? legacySettings.loginUser : null;
        if (legacyCookie || legacyUser) {
          credentials = { cookie: legacyCookie, loginUser: legacyUser };
          needsRewrite = true;
        }
      }

      const db = mergeCredentials(libraryRaw, credentials);
      if (needsRewrite) {
        try { writeNow(db); } catch (err) { logError('迁移凭证失败', err); }
      }
      return { db, fromFile: true, dir, paths: this.paths, schemaVersion: SCHEMA_VERSION };
    },

    // 渲染层每次保存都会调用，这里做防抖合并，避免拖动音量时每次 input 都写盘
    /** @param {StoreDb} db */
    scheduleSave(db) {
      pendingDb = db;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const snapshot = pendingDb;
        pendingDb = null;
        if (!snapshot) return;
        try { writeNow(snapshot); } catch (err) { logError('写入失败', err); }
      }, SAVE_DEBOUNCE_MS);
      // 不阻止进程退出（Electron 下由 before-quit 主动 flush）
      if (typeof timer.unref === 'function') timer.unref();
    },

    /** @returns {boolean} */
    flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      const snapshot = pendingDb;
      pendingDb = null;
      if (!snapshot) return true;
      try {
        writeNow(snapshot);
        return true;
      } catch (err) {
        logError('退出前写入失败', err);
        return false;
      }
    },
  };
}

module.exports = { createStorage, SCHEMA_VERSION };
