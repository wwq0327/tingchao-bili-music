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

import fs from 'node:fs';
import path from 'node:path';

const SCHEMA_VERSION = 6;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const SAVE_DEBOUNCE_MS = 300;
const LOG_MAX_BYTES = 256 * 1024;
const BACKUP_KEEP = 3;

export interface StoragePaths {
  library: string;
  credentials: string;
  backups: string;
  log: string;
}

export interface StorageOptions {
  dir: string;
}

export interface Storage {
  dir: string;
  paths: StoragePaths;
  schemaVersion: number;
  load(): StoreLoadResult;
  scheduleSave(db: StoreDb): void;
  flush(): boolean;
  backup(): string;
}

const defaultSettings = (): StoreSettings => ({
  quality: 'auto',
  volume: 0.8,
  loop: 'list',
  cookie: '',
  loginUser: null,
  feedOrder: 'foryou',
  shuffle: false,
  skin: 'default',
  rate: 1,
  resume: true,
  normalizeLoudness: false,
});

const defaultLibrary = (): StoreDb => ({
  version: SCHEMA_VERSION,
  albums: [{ id: 'default', name: '默认歌单', tracks: [], createdAt: Date.now() }],
  liked: [],
  history: [],
  savedPlaylists: [],
  playStats: {},
  disliked: [],
  resume: {},
  settings: defaultSettings(),
});

const defaultCredentials = (): StoreCredentials => ({ cookie: '', loginUser: null });

type JsonObject = Record<string, any>;

function isPlainObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readJsonFile(file: string): JsonObject | null {
  try {
    const data: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isPlainObject(data) ? data : null;
  } catch {
    // 不存在、损坏、无权限都走这里；调用方据此判断是否需要迁移
    return null;
  }
}

// 原子写：先写临时文件并 fsync，再 rename 覆盖。断电时要么是旧文件，要么是新文件。
function writeJsonAtomic(file: string, data: unknown): void {
  const tmp = `${file}.tmp`;
  let fd: number | null = null;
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

export function createStorage(options: StorageOptions): Storage {
  const { dir } = options;
  const libraryPath = path.join(dir, 'library.json');
  const credentialsPath = path.join(dir, 'credentials.json');
  const backupsDir = path.join(dir, 'backups');
  const logPath = path.join(dir, 'logs', 'store.log');

  let pendingDb: StoreDb | null = null;
  let timer: NodeJS.Timeout | null = null;

  function ensureDir(): void {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: DIR_MODE });
  }

  function logError(context: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    try {
      ensureDir();
      try {
        const st = fs.statSync(logPath);
        if (st.size > LOG_MAX_BYTES) fs.truncateSync(logPath, 0);
      } catch { /* 首次写入 */ }
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${context}: ${message}\n`, { mode: FILE_MODE });
    } catch { /* 日志失败不能再抛 */ }
    console.error(`[store] ${context}: ${message}`);
  }

  // 内存对象里凭证和业务数据是在一起的（上层 API 保持不变），落盘时才拆开
  function splitDb(db: StoreDb): { library: StoreDb; credentials: StoreCredentials } {
    const source: JsonObject = isPlainObject(db) ? db : {};
    const library: JsonObject = { ...source };
    const settings: JsonObject = isPlainObject(source.settings) ? { ...source.settings } : {};
    const credentials: StoreCredentials = {
      cookie: typeof settings.cookie === 'string' ? settings.cookie : '',
      loginUser: isPlainObject(settings.loginUser) ? settings.loginUser : null,
    };
    delete settings.cookie;
    delete settings.loginUser;
    library.settings = settings;
    // 版本号原样落盘：主进程只做结构兜底，版本迁移统一交给渲染层的 migrate()。
    // 这里强行写成最新版本，会让渲染层的 v2 → v3 反推（history → playStats）被跳过。
    const version = Number(source.version);
    library.version = Number.isFinite(version) && version > 0 ? version : 1;
    return { library: library as unknown as StoreDb, credentials };
  }

  function mergeCredentials(
    library: Partial<StoreDb> | null | undefined,
    credentials: Partial<StoreCredentials> | null | undefined,
  ): StoreDb {
    const source: JsonObject = isPlainObject(library) ? library : {};
    const creds: JsonObject = isPlainObject(credentials) ? credentials : {};
    const merged: JsonObject = { ...defaultLibrary(), ...source };
    merged.settings = {
      ...defaultSettings(),
      ...(isPlainObject(source.settings) ? source.settings : {}),
      cookie: typeof creds.cookie === 'string' ? creds.cookie : '',
      loginUser: isPlainObject(creds.loginUser) ? creds.loginUser : null,
    };
    if (!Array.isArray(merged.albums) || !merged.albums.length) merged.albums = defaultLibrary().albums;
    if (!Array.isArray(merged.liked)) merged.liked = [];
    if (!Array.isArray(merged.history)) merged.history = [];
    if (!Array.isArray(merged.savedPlaylists)) merged.savedPlaylists = [];
    if (!isPlainObject(merged.playStats)) merged.playStats = {};
    if (!Array.isArray(merged.disliked)) merged.disliked = [];
    if (!isPlainObject(merged.resume)) merged.resume = {};
    if (typeof merged.settings.feedOrder !== 'string') merged.settings.feedOrder = 'foryou';
    if (typeof merged.settings.shuffle !== 'boolean') merged.settings.shuffle = false;
    if (typeof merged.settings.skin !== 'string' || !merged.settings.skin) merged.settings.skin = 'default';
    // 已废弃字段：lastAlbum 只写不读，stats.totalPlayed 累加却不展示。
    // 必须显式删——上面的展开会把旧数据里的残留原样带回来。
    delete merged.stats;
    delete merged.settings.lastAlbum;
    // 保留读到的版本号（没有就当 v1），让渲染层按 fromVersion 跑完整迁移链。
    const version = Number(source.version);
    merged.version = Number.isFinite(version) && version > 0 ? version : 1;
    return merged as unknown as StoreDb;
  }

  function writeNow(db: StoreDb): void {
    const { library, credentials } = splitDb(db);
    ensureDir();
    writeJsonAtomic(libraryPath, library);
    writeJsonAtomic(credentialsPath, credentials);
  }

  // 把防抖窗口里挂着的改动立刻写盘。flush() 与 backup() 共用。
  function flushPending(): boolean {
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
  }

  const paths: StoragePaths = { library: libraryPath, credentials: credentialsPath, backups: backupsDir, log: logPath };

  return {
    dir,
    paths,
    schemaVersion: SCHEMA_VERSION,

    // 同步读取，供 preload 的同步 IPC 调用。文件不存在时返回 fromFile=false，由渲染层做首次迁移。
    load(): StoreLoadResult {
      ensureDir();
      const libraryRaw = readJsonFile(libraryPath);
      if (!libraryRaw) {
        return { db: null, fromFile: false, dir, paths, schemaVersion: SCHEMA_VERSION };
      }
      const credentialsRaw = readJsonFile(credentialsPath);
      let credentials: Partial<StoreCredentials> = credentialsRaw || defaultCredentials();
      let needsRewrite = false;

      // 兼容早期把 cookie 塞在 library.json 里的形态：读出来，顺手搬到 credentials.json
      if (!credentialsRaw) {
        const legacySettings: JsonObject = isPlainObject(libraryRaw.settings) ? libraryRaw.settings : {};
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
      return { db, fromFile: true, dir, paths, schemaVersion: SCHEMA_VERSION };
    },

    // 渲染层每次保存都会调用，这里做防抖合并，避免拖动音量时每次 input 都写盘
    scheduleSave(db: StoreDb): void {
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

    flush(): boolean {
      return flushPending();
    },

    // 导入前的安全网。先把主进程防抖里的改动落盘，再把当前 library.json 复制一份到 backups/，
    // 只保留最近 BACKUP_KEEP 份。只备份业务数据：credentials.json 不复制，凭证不该散到多处。
    // 返回备份文件路径；还没有 library.json 时返回空串。
    backup(): string {
      flushPending();
      if (!fs.existsSync(libraryPath)) return '';
      try {
        fs.mkdirSync(backupsDir, { recursive: true, mode: DIR_MODE });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        let target = path.join(backupsDir, `library-${stamp}.json`);
        for (let n = 1; fs.existsSync(target) && n < 100; n += 1) {
          target = path.join(backupsDir, `library-${stamp}-${n}.json`);
        }
        fs.copyFileSync(libraryPath, target);
        try { fs.chmodSync(target, FILE_MODE); } catch { /* 某些文件系统不支持 */ }

        const kept = fs.readdirSync(backupsDir)
          .filter((name) => /^library-.*\.json$/.test(name))
          .map((name) => ({ name, mtime: fs.statSync(path.join(backupsDir, name)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime);
        for (const old of kept.slice(BACKUP_KEEP)) {
          try { fs.unlinkSync(path.join(backupsDir, old.name)); } catch { /* 删不掉不影响本次备份 */ }
        }
        return target;
      } catch (err) {
        logError('备份失败', err);
        return '';
      }
    },
  };
}

export { SCHEMA_VERSION };
