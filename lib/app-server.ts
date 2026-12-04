// 内嵌 HTTP 服务：静态页面 + B 站代理 + 音轨/图片转发。
// 只监听 127.0.0.1，页面与上游之间隔一层，渲染进程不直接持有 Node 能力。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as bili from './bili';
import * as cache from './cache';
import * as categories from './categories';
import * as login from './login';
import * as appLog from './app-log';
import * as coverCache from './cover-cache';
import * as taste from './taste';
import * as skins from './skins';
import { dataDir, PROJECT_ROOT } from './paths';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const AUDIO_HOSTS = [
  'bilibili.com', 'hdslb.com', 'biliapi.net', 'bilivideo.com',
  'biliimg.com', 'bilibili.cn', 'biliintl.com', 'mountaintoys.cn',
];

// 上游响应头到达前的等待上限。音频是长流，超时只作用于响应头阶段，不会掐断正在播的歌。
const AUDIO_TIMEOUT_MS = 20000;
const IMAGE_TIMEOUT_MS = 10000;
const IMAGE_HOSTS = ['hdslb.com', 'bilibili.com', 'biliimg.com'];

// 并发上限执行器在 lib/taste.ts（mapLimit）：推荐链路用它，HTTP 层不再需要。

// 音轨地址登记表。<audio> 标签发不了自定义请求头，所以不能让 Cookie 走 URL；
// 改为 /api/track 发一个不透明 id，代理端按 id 查回真实地址和 Cookie。
const AUDIO_TTL = 6 * 60 * 60 * 1000;
const AUDIO_MAX = 300;

interface AudioEntry {
  urls: string[];
  cookie: string;
  ts: number;
}

const audioRegistry = new Map<string, AudioEntry>();

function registerAudio(entry: { urls: string[]; cookie: string }): string {
  const id = crypto.randomBytes(12).toString('hex');
  audioRegistry.set(id, { ...entry, ts: Date.now() });
  // 超出上限时淘汰 ts 最小的一项。ts 由 lookupAudio 持续刷新，所以这里淘汰的是
  // 「最久没被访问」的，而不是「最早登记」的——正在播的曲目不会被挤掉。
  if (audioRegistry.size > AUDIO_MAX) {
    const oldest = [...audioRegistry.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
    if (oldest) audioRegistry.delete(oldest[0]);
  }
  return `/audio?id=${id}`;
}

function lookupAudio(id: string | null): AudioEntry | null {
  if (!id) return null;
  const entry = audioRegistry.get(id);
  if (!entry) return null;
  const now = Date.now();
  if (now - entry.ts > AUDIO_TTL) { audioRegistry.delete(id); return null; }
  // 访问即刷新时间戳，ts 因此表示「最后访问时间」，registerAudio 里按 ts 淘汰最旧项就成了 LRU。
  // 不刷新的话淘汰顺序是注册序：长时间播放后最早登记的 id 可能正是正在播的那首，
  // 被淘汰后中途 404。播放中浏览器会持续发 Range 请求，每次都会走到这里。
  entry.ts = now;
  return entry;
}

// 退出登录后把已登记音轨上的凭证抹掉：当前曲目继续播，
// 但后续的 Range 请求不会再带着旧 SESSDATA 打上游。
function clearAudioCookie(cookie: string): number {
  if (!cookie) return 0;
  let cleared = 0;
  for (const entry of audioRegistry.values()) {
    if (entry.cookie === cookie) { entry.cookie = ''; cleared += 1; }
  }
  return cleared;
}

interface ErrorPayload {
  error: string;
  code: string;
  kind: bili.ErrorKind;
}

function errorPayload(err: any): ErrorPayload {
  if (err instanceof bili.BiliError) return { error: err.message, code: err.code, kind: err.kind };
  const msg = String(err?.message || err || '服务器内部错误');
  if (err?.name === 'AbortError' || /fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network/i.test(msg)) {
    return { error: '连接 B 站失败，请检查网络后重试', code: 'NETWORK', kind: 'retry' };
  }
  // 非业务错误不透传上游原文：可能含内部地址、请求参数或堆栈片段，只落日志。
  // 打包后没有终端，必须落盘到 logs/app.log，否则这类错误完全无从查起。
  appLog.logError('server', err);
  return { error: '服务暂时不可用，请稍后重试', code: 'UPSTREAM', kind: 'retry' };
}

const BVID_RE = bili.BVID_RE;
const CID_RE = /^\d{1,20}$/;
const BAD_BVID = { error: 'bvid 格式不正确', code: 'BAD_REQUEST', kind: 'skip' };
const BAD_CID = { error: 'cid 格式不正确', code: 'BAD_REQUEST', kind: 'skip' };

// 搜索排序口径。发现页与搜索页共用，前端只传这几个值，其余一律回落综合排序。
const ORDER_VALUES = ['totalrank', 'pubdate', 'click', 'stow', 'dm'];

// 请求体上限。/api/for-you 只收播放统计，几十 KB 足够；不设上限等于让本机服务白吃内存。
const BODY_MAX_BYTES = 512 * 1024;

const STATUS_FOR: Record<string, number> = {
  RATE_LIMITED: 429,
  NETWORK: 502,
  UPSTREAM: 502,
  VIDEO_GONE: 404,
  VIDEO_PAYWALL: 403,
  VIDEO_UNAVAILABLE: 404,
  NO_AUDIO_TRACK: 404,
  NO_SEASON: 404,
};

function statusFor(code: string, fallback = 500): number {
  return STATUS_FOR[code] || fallback;
}

export interface AppServerOptions {
  publicDir: string;
  envCookie?: string;
  vendorDir?: string | null;
}

export function createAppServer(options: AppServerOptions): http.Server {
  const { publicDir, envCookie = '' } = options;
  const rootDir = path.resolve(publicDir);
  // 启动时清一次过期封面，避免缓存目录只增不减
  coverCache.prune();

  function json(res: http.ServerResponse, status: number, data: unknown): void {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  function serveStatic(res: http.ServerResponse, pathname: string): void {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.resolve(rootDir, rel);
    // 用相对路径判断越界，而不是字符串前缀（public-evil 这类同前缀目录会被误放行）。
    const inner = path.relative(rootDir, file);
    if (inner.startsWith('..') || path.isAbsolute(inner)) return json(res, 403, { error: '禁止访问' });
    const ext = path.extname(file);
    fs.readFile(file, (err, data) => {
      if (err) return json(res, 404, { error: '文件不存在' });
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        // HTML 每次校验，静态资源给短缓存，避免每次启动全量重读。
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      });
      res.end(data);
    });
  }

  // ---------- 皮肤 ----------
  const SKIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
  const builtinSkinDir = (id: string) => path.join(rootDir, 'skins', id);
  const userSkinDir = (id: string) => path.join(dataDir(), 'skins', id);

  // 皮肤要求的最低版本要和当前版本比；读不到版本号时跳过这项检查，而不是把所有皮肤都拒掉
  const appVersion = (() => {
    try { return (JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')) as { version?: string }).version || null; }
    catch { return null; }
  })();

  interface SkinEntry {
    id: string; name: string; version: string; author: string; builtin: boolean;
    hasStyle: boolean; hasPreview: boolean;
    /** 清单里的底色与强调色，没有预览图时用来拼色块 */
    bg: string; accent: string;
    /** 一句话说明，没有则为空 */
    desc: string;
  }

  const DEFAULT_SKIN = { bg: '#f4f6fa', accent: '#1d5fa6' };

  function readSkinEntry(id: string, dir: string, builtin: boolean): SkinEntry | null {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, 'skin.json'), 'utf8'));
      const check = skins.validateManifest(m);
      if (!check.manifest || check.manifest.id !== id) return null;
      const has = (f: string) => fs.existsSync(path.join(dir, f));
      return { id, name: check.manifest.name, version: check.manifest.version, author: check.manifest.author || '',
        builtin, hasStyle: has('style.css'), hasPreview: has('preview.png'),
        bg: check.manifest.tokens.bg || DEFAULT_SKIN.bg, accent: check.manifest.tokens.accent || DEFAULT_SKIN.accent,
        desc: check.manifest.description || '' };
    } catch { return null; }
  }

  function listSkinEntries(): SkinEntry[] {
    const out: SkinEntry[] = [{ id: 'default', name: '听潮（默认）', version: '', author: '', builtin: true, hasStyle: false, hasPreview: true, ...DEFAULT_SKIN, desc: '' }];
    const seen = new Set(['default']);
    for (const [base, builtin] of [[builtinSkinDir(''), true], [path.join(dataDir(), 'skins'), false]] as [string, boolean][]) {
      let names: string[] = [];
      try { names = fs.readdirSync(base); } catch { /* 目录还不存在 */ }
      for (const id of names) {
        if (seen.has(id) || !SKIN_ID_RE.test(id)) continue;
        const entry = readSkinEntry(id, path.join(base, id), builtin);
        if (entry) { out.push(entry); seen.add(id); }
      }
    }
    return out;
  }

  function sendSkinFile(res: http.ServerResponse, file: string, type: string): boolean {
    if (!fs.existsSync(file)) return false;
    const data = fs.readFileSync(file);
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    res.end(data);
    return true;
  }

  async function apiSkinImport(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    let size = 0;
    await new Promise<void>((resolve) => {
      req.on('data', (c: Buffer) => { size += c.length; if (size <= skins.MAX_SKIN_ZIP_BYTES) chunks.push(c); });
      req.on('end', resolve); req.on('error', resolve); req.on('close', resolve);
    });
    if (size > skins.MAX_SKIN_ZIP_BYTES) return json(res, 413, { error: `皮肤包超过 ${skins.MAX_SKIN_ZIP_BYTES / 1024 / 1024} MB` });
    const result = skins.importSkinArchive(Buffer.concat(chunks), appVersion || '0.0.0');
    if (!result.skin) return json(res, 400, { error: result.errors.join('；') });
    const { manifest, style, preview } = result.skin;
    if (!appVersion && manifest.minAppVersion) return json(res, 400, { error: '当前无法确认应用版本，不能导入带版本要求的皮肤' });
    if (fs.existsSync(builtinSkinDir(manifest.id))) return json(res, 400, { error: `「${manifest.name}」与内置皮肤重名，请改一个 id` });
    const dir = userSkinDir(manifest.id);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'skin.json'), JSON.stringify(manifest, null, 2) + '\n');
    if (style !== null) fs.writeFileSync(path.join(dir, 'style.css'), style);
    if (preview) fs.writeFileSync(path.join(dir, 'preview.png'), preview);
    const entry = readSkinEntry(manifest.id, dir, false);
    return entry ? json(res, 200, { skin: entry }) : json(res, 500, { error: '皮肤已写入，但读取失败' });
  }

  async function apiSkinDelete(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve) => {
      req.on('data', (c: Buffer) => chunks.push(c)); req.on('end', resolve); req.on('error', resolve);
    });
    let id = '';
    try { id = String((JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { id?: unknown }).id || ''); } catch { /* 下面按非法 id 处理 */ }
    if (!SKIN_ID_RE.test(id) || id === 'default') return json(res, 400, { error: '皮肤 id 不合法' });
    if (fs.existsSync(builtinSkinDir(id))) return json(res, 400, { error: '内置皮肤不能删除' });
    if (!fs.existsSync(userSkinDir(id))) return json(res, 404, { error: '皮肤不存在' });
    fs.rmSync(userSkinDir(id), { recursive: true, force: true });
    return json(res, 200, { ok: true });
  }

  // 上游 body 转发。客户端断开（切歌、拖动进度）时立刻取消上游，
  // 否则 reader 和等待 drain 的 Promise 会一直挂着，直到进程回收。
  async function pipeBody(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const reader = body.getReader();
    let aborted = false;
    let release: (() => void) | null = null;
    const onClose = () => {
      if (res.writableEnded) return;
      aborted = true;
      reader.cancel().catch(() => {});
      if (release) release();
    };
    res.once('close', onClose);
    try {
      for (;;) {
        if (aborted) break;
        const { done, value } = await reader.read();
        if (done || aborted) break;
        if (value && !res.write(value)) {
          await new Promise<void>((resolve) => {
            release = resolve;
            res.once('drain', resolve);
          });
          release = null;
        }
      }
    } catch {
      aborted = true;
    } finally {
      res.off('close', onClose);
      if (aborted) await reader.cancel().catch(() => {});
    }
    if (aborted) {
      if (!res.writableEnded) res.destroy();
      return;
    }
    res.end();
  }

  // 上游连接的控制器：响应头到达前套超时，客户端断开时 abort 上游。
  // 裸 fetch 的问题在于上游 CDN 挂起时 socket 与 reader 会长期驻留；音频代理还带 Range，
  // 拖动进度会叠加多条悬挂连接，而 pipeBody 只覆盖「响应已到、客户端断开」。
  //
  // 超时只覆盖响应头到达前：音频是长流，body 读取阶段套超时会把正在播的长歌自己掐断。
  function upstreamControl(res: http.ServerResponse, timeoutMs: number): {
    signal: AbortSignal;
    headersReceived(): void;
    release(): void;
  } {
    const controller = new AbortController();
    const onClose = () => controller.abort();
    res.once('close', onClose);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return {
      signal: controller.signal,
      // 响应头已到：撤掉超时，保留 close 监听——body 阶段客户端断开仍要 abort 上游。
      headersReceived() { clearTimeout(timer); },
      // 请求结束（成功、失败或客户端断开）：撤监听并释放上游。
      release() { clearTimeout(timer); res.off('close', onClose); controller.abort(); },
    };
  }

  // Cookie 只从请求头读，不出现在 URL、日志或浏览器历史里。
  function cookieOf(req: http.IncomingMessage): string {
    const header = req.headers['x-bili-cookie'];
    const value = Array.isArray(header) ? header[0] : header;
    return (value || envCookie || '').trim();
  }

  function hostAllowed(hostname: string, list: string[]): boolean {
    const host = hostname.toLowerCase();
    return list.some((s) => host === s || host.endsWith(`.${s}`));
  }

  // 歌单判定与分类在 lib/taste.ts（probePlaylists）：推荐路径与搜索路径共用一套判断，
  // 「什么算歌单」只在那里定义一次。

  // ---------- 内容发现 ----------

  async function apiFeed(req: http.IncomingMessage, res: http.ServerResponse, u: URL): Promise<void> {
    const categoryId = u.searchParams.get('category') || 'huayu';
    const page = Math.max(1, Math.min(Number(u.searchParams.get('page') || 1), 50));
    const pageSize = Math.max(6, Math.min(Number(u.searchParams.get('pageSize') || 24), 40));
    const orderParam = u.searchParams.get('order') || '';
    const order = ORDER_VALUES.includes(orderParam) ? orderParam : 'totalrank';
    const cookie = cookieOf(req);

    const category = categories.getCategory(categoryId);
    if (!category) return json(res, 400, { error: '未知分类' });

    const key = `feed:${categoryId}:${page}:${pageSize}:${order}:${bili.cookieTag(cookie)}`;
    const degradedKey = `${key}:degraded`;
    if (u.searchParams.get('refresh') === '1') {
      cache.drop(key);
      cache.drop(degradedKey);
    }

    // 正常结果缓存 10 分钟。降级结果单独放一个 key、只留 30 秒：
    // 风控一恢复，下一次刷新就能拿回搜索源，不会被 10 分钟缓存锁死。
    const cached = cache.get<any>(key);
    if (cached) return json(res, 200, cached);
    const degraded = cache.get<any>(degradedKey);
    if (degraded) return json(res, 200, degraded);

    let payload: any;
    try {
      // 主路径：搜索按关键词翻页，内容近乎无限。
      const result = await bili.searchVideos({
        keyword: category.keyword, page, pageSize, order, cookie,
      });
      payload = {
        items: result.items,
        page,
        hasMore: page < Math.min(result.numPages || 1, 50),
        total: result.numResults,
        source: 'search',
        order,
      };
    } catch (err) {
      // 降级：搜索被风控时退回音乐分区列表（只有前几页）。
      if (page > 3) {
        payload = { items: [], page, hasMore: false, total: 0, source: 'none' };
      } else {
        const data = await bili.getRegionVideos({ rid: 3, pn: page, ps: pageSize, cookie });
        const items = (data.archives || []).map(bili.normalizeVideo);
        payload = {
          items,
          page,
          hasMore: items.length > 0 && page < 3,
          total: 0,
          source: 'region',
          degradedReason: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (payload.source === 'search') cache.set(key, payload, 10 * 60 * 1000);
    else if (payload.source === 'region') cache.set(degradedKey, payload, 30 * 1000);
    return json(res, 200, payload);
  }

  // 推荐歌单（冷启动与兜底路径）：搜索「合集」类关键词，逐个探合集字段。
  // 搜索结果里的 episode_count_text 不可靠（实测 0/20），只能探 view 接口。
  async function apiPlaylists(req: http.IncomingMessage, res: http.ServerResponse, u: URL): Promise<void> {
    const categoryId = u.searchParams.get('category') || 'huayu';
    const limit = Math.max(2, Math.min(Number(u.searchParams.get('limit') || 8), 12));
    const cookie = cookieOf(req);
    const category = categories.getCategory(categoryId);
    if (!category) return json(res, 400, { error: '未知分类' });

    const key = `playlists:${categoryId}:${limit}:${bili.cookieTag(cookie)}`;
    const items = await cache.wrap(key, 30 * 60 * 1000, async () => {
      const { items: candidates } = await bili.searchVideos({
        keyword: `${category.keyword} 合集`,
        page: 1,
        pageSize: 16,
        cookie,
      });
      const looksLikeAlbum = candidates.filter((c) => /合集|歌单|精选|专辑|连播|全\s*\d+\s*首|小时/.test(c.title));
      // 探测池 8：切一次分类是 2 次搜索 + 这里每个候选一次 view 探测（4 并发），
      // 池子越大上游请求放大越厉害。合集够用时 limit 仍能凑满，不够时推荐位少一两个。
      const pool = (looksLikeAlbum.length >= 4 ? looksLikeAlbum : candidates).slice(0, 8);
      // 歌单在前、拼盘在后，两类不混排；拼盘最多补 2 个（上限在 taste.TUNING 里）。
      return taste.probePlaylists(pool, cookie, { limit });
    });
    return json(res, 200, items);
  }

  // ---------- 个性化推荐 ----------
  // 这里只做 HTTP 适配：读 body、校验方法、交给 lib/taste.ts 的 recommend()。
  // 算法本体（画像、候选、打分、歌单分类、缓存）全部在 taste.ts，其他程序可直接调用它。

  function readJsonBody(req: http.IncomingMessage): Promise<any | null> {
    return new Promise((resolve) => {
      let size = 0;
      let done = false;
      const chunks: Buffer[] = [];
      const finish = (value: any | null) => { if (!done) { done = true; resolve(value); } };
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > BODY_MAX_BYTES) { req.destroy(); finish(null); return; }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
        catch { finish(null); }
      });
      req.on('error', () => finish(null));
    });
  }

  async function apiForYou(req: http.IncomingMessage, res: http.ServerResponse, u: URL): Promise<void> {
    if (req.method !== 'POST') return json(res, 405, { error: '不支持的请求方法' });
    const body = await readJsonBody(req);
    if (!body) return json(res, 400, { error: '请求体不是合法 JSON', code: 'BAD_REQUEST', kind: 'skip' });
    const result = await taste.recommend(body, {
      cookie: cookieOf(req),
      limit: Number(u.searchParams.get('limit') || 24),
      playlistLimit: Number(u.searchParams.get('playlistLimit') || 8),
      refresh: u.searchParams.get('refresh') === '1',
      exclude: body.exclude,
    });
    return json(res, 200, result);
  }

  async function apiSearch(req: http.IncomingMessage, res: http.ServerResponse, u: URL): Promise<void> {
    const keyword = (u.searchParams.get('keyword') || '').trim();
    if (!keyword) return json(res, 400, { error: '缺少搜索关键词' });
    const page = Math.max(1, Math.min(Number(u.searchParams.get('page') || 1), 50));
    const type = u.searchParams.get('type') === 'playlist' ? 'playlist' : 'video';
    const orderParam = u.searchParams.get('order') || '';
    const order = ORDER_VALUES.includes(orderParam) ? orderParam : 'totalrank';
    const cookie = cookieOf(req);

    if (type === 'playlist') {
      const key = `searchpl:${keyword}:${page}:${bili.cookieTag(cookie)}`;
      const items = await cache.wrap(key, 10 * 60 * 1000, async () => {
        const { items: candidates } = await bili.searchVideos({
          keyword: `${keyword} 合集 歌单`, page, pageSize: 20, cookie,
        });
        const pool = candidates.slice(0, 14);
        // 搜索页不卡拼盘数量：用户是带着「找歌单」的意图来的，两类都列出来更诚实。
        return taste.probePlaylists(pool, cookie, { compilationLimit: pool.length });
      });
      return json(res, 200, { ...items, page, hasMore: page < 20, type });
    }

    const result = await bili.searchVideos({ keyword, page, pageSize: 24, order, cookie });
    return json(res, 200, {
      items: result.items,
      page,
      hasMore: page < Math.min(result.numPages || 1, 50),
      total: result.numResults,
      type: 'video',
      order,
    });
  }

  async function apiSeason(req: http.IncomingMessage, res: http.ServerResponse, u: URL): Promise<void> {
    const bvid = u.searchParams.get('bvid');
    if (!bvid) return json(res, 400, { error: '缺少 bvid 参数' });
    if (!BVID_RE.test(bvid)) return json(res, 400, BAD_BVID);
    const season = await bili.getSeason(bvid, cookieOf(req));
    if (!season) return json(res, 404, { error: '这个视频不是合集，时长也不够作为拼盘', code: 'NO_SEASON', kind: 'skip' });
    return json(res, 200, season);
  }

  // ---------- 播放 ----------

  async function apiTrack(req: http.IncomingMessage, res: http.ServerResponse, u: URL): Promise<void> {
    const bvid = u.searchParams.get('bvid');
    if (!bvid) return json(res, 400, { error: '缺少 bvid 参数' });
    if (!BVID_RE.test(bvid)) return json(res, 400, BAD_BVID);
    const cookie = cookieOf(req);
    const quality = u.searchParams.get('quality') || 'auto';

    let cid: string | null = u.searchParams.get('cid');
    if (cid && !CID_RE.test(cid)) return json(res, 400, BAD_CID);
    let info: bili.VideoInfo | null = null;
    try {
      info = await bili.getVideoInfo(bvid, cookie);
    } catch (err) {
      // 没有 cid 就没法继续；有 cid（来自合集集数）时跳过详情直接试 playurl，错误由它来报。
      if (!cid) throw err;
    }
    if (!cid && info) cid = String(info.cid);
    if (!cid) return json(res, 400, { error: '缺少 cid 且无法获取视频信息', code: 'BAD_REQUEST', kind: 'skip' });

    const play = await bili.getPlayInfo(bvid, cid, cookie);
    const audio = bili.pickAudio(play, quality);
    if (!audio) {
      return json(res, 404, {
        error: '该视频没有独立音轨（可能是教学、解说或纯视频内容），无法作为音频播放',
        code: 'NO_AUDIO_TRACK',
        kind: 'skip',
      });
    }
    const season = info?.ugc_season
      ? {
        bvid,
        title: String(info.ugc_season.title || '').trim(),
        epCount: info.ugc_season.ep_count || 0,
      }
      : null;

    return json(res, 200, {
      bvid,
      cid,
      url: registerAudio({ urls: [audio.baseUrl, ...(audio.backupUrl || [])].filter(Boolean), cookie }),
      bandwidth: audio.bandwidth,
      mimeType: audio.mimeType,
      qualityId: audio.id,
      qualityLabel: audio.quality.label,
      qualityNote: audio.quality.note,
      available: audio.available,
      duration: info?.duration || 0,
      title: info?.title || '',
      author: info?.owner?.name || '',
      // mid 用来在本地累计「常听 UP 主」画像，播放统计靠它聚合。
      mid: info?.owner?.mid ? String(info.owner.mid) : '',
      pic: bili.normalizePic(info?.pic || ''),
      season,
    });
  }

  async function apiChapters(req: http.IncomingMessage, res: http.ServerResponse, u: URL): Promise<void> {
    const bvid = u.searchParams.get('bvid');
    const cid = u.searchParams.get('cid');
    if (!bvid || !cid) return json(res, 400, { error: '缺少 bvid 或 cid' });
    if (!BVID_RE.test(bvid)) return json(res, 400, BAD_BVID);
    if (!CID_RE.test(cid)) return json(res, 400, BAD_CID);
    const chapters = await bili.getChapters(bvid, cid, cookieOf(req));
    return json(res, 200, { chapters });
  }

  async function proxyAudio(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    u: URL,
    isHead: boolean,
  ): Promise<void> {
    const entry = lookupAudio(u.searchParams.get('id'));
    if (!entry) return json(res, 404, { error: '音轨地址已失效，请重新播放', code: 'AUDIO_EXPIRED', kind: 'skip' });
    const headers: Record<string, string> = { 'User-Agent': bili.UA, 'Referer': bili.REFERER };
    const range = req.headers.range;
    if (range) headers.Range = range;
    if (entry.cookie) headers.Cookie = entry.cookie;

    // 主地址失败时依次换备用 CDN。超时与客户端断开都算「该地址失败」，继续下一个。
    const ctl = upstreamControl(res, AUDIO_TIMEOUT_MS);
    let upstream: Response | null = null;
    let lastStatus = 0;
    for (const target of entry.urls) {
      const parsed = new URL(target);
      if (!hostAllowed(parsed.hostname, AUDIO_HOSTS)) continue;
      try {
        upstream = await fetch(target, { headers, method: isHead ? 'HEAD' : 'GET', signal: ctl.signal });
      } catch {
        upstream = null;
        continue;
      }
      if (upstream.status === 404 || upstream.status === 405) {
        if (upstream.body) await upstream.body.cancel();
        try { upstream = await fetch(target, { headers, method: 'GET', signal: ctl.signal }); } catch { upstream = null; continue; }
      }
      if (upstream.ok || upstream.status === 206) break;
      lastStatus = upstream.status;
      if (upstream.body) await upstream.body.cancel();
      upstream = null;
    }
    if (!upstream) {
      ctl.release();
      return json(res, 502, { error: lastStatus ? `音轨服务器返回 ${lastStatus}` : '音轨服务器连接失败', code: 'UPSTREAM', kind: 'retry' });
    }
    ctl.headersReceived();
    const outHeaders: Record<string, string | number> = {
      'Content-Type': upstream.headers.get('content-type') || 'audio/mp4',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    for (const key of ['content-length', 'content-range', 'etag']) {
      const value = upstream.headers.get(key);
      if (value) outHeaders[key] = value;
    }
    res.writeHead(upstream.status === 206 ? 206 : 200, outHeaders);
    if (isHead || !upstream.body) { ctl.release(); res.end(); return; }
    try {
      await pipeBody(req, res, upstream.body);
    } finally {
      ctl.release();
    }
  }

  async function proxyImage(req: http.IncomingMessage, res: http.ServerResponse, u: URL): Promise<void> {
    const imageUrl = u.searchParams.get('u');
    if (!imageUrl) return json(res, 400, { error: '缺少图片地址' });
    let parsed: URL;
    try { parsed = new URL(imageUrl); } catch { return json(res, 400, { error: '图片地址格式错误' }); }
    if (!hostAllowed(parsed.hostname, IMAGE_HOSTS)) {
      return json(res, 403, { error: `图片域名不在白名单内：${parsed.hostname}` });
    }

    // 命中磁盘缓存就不再打上游：重启后几百张封面不用重新拉一遍。
    const cached = coverCache.get(imageUrl);
    if (cached) {
      res.writeHead(200, {
        'Content-Type': cached.contentType,
        'Cache-Control': 'public, max-age=86400',
      });
      res.end(cached.body);
      return;
    }

    const ctl = upstreamControl(res, IMAGE_TIMEOUT_MS);
    let upstream: Response;
    try {
      upstream = await fetch(imageUrl, {
        headers: { 'User-Agent': bili.UA, 'Referer': bili.REFERER },
        signal: ctl.signal,
      });
    } catch {
      ctl.release();
      return json(res, 502, { error: '图片服务器连接失败', code: 'UPSTREAM', kind: 'retry' });
    }
    ctl.headersReceived();
    if (!upstream.ok) {
      if (upstream.body) await upstream.body.cancel().catch(() => {});
      ctl.release();
      return json(res, 502, { error: `图片服务器返回 ${upstream.status}` });
    }
    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    // 封面只有几十 KB，整份读完再回写；上游失败不写缓存。
    let body: Buffer;
    try {
      body = Buffer.from(await upstream.arrayBuffer());
    } catch {
      ctl.release();
      return json(res, 502, { error: '图片读取失败', code: 'UPSTREAM', kind: 'retry' });
    }
    ctl.release();
    coverCache.put(imageUrl, body, contentType);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(body);
  }

  // ---------- 登录 ----------

  // 登录类接口一律不读已存的 Cookie：扫码过程必须是干净会话，status 则显式指定。
  async function apiLoginStatus(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const header = req.headers['x-bili-cookie'];
    const raw = Array.isArray(header) ? header[0] : header;
    const cookie = login.normalizeCookie(raw || '');
    if (!cookie) return json(res, 200, { isLogin: false });
    const user = await login.getUserInfo(cookie);
    return json(res, 200, user ? { isLogin: true, user } : { isLogin: false });
  }

  async function apiLoginPoll(req: http.IncomingMessage, res: http.ServerResponse, u: URL): Promise<void> {
    const key = (u.searchParams.get('qrcodeKey') || '').trim();
    if (!/^[0-9a-f]{32}$/i.test(key)) return json(res, 400, { error: '缺少或非法的 qrcodeKey', code: 'BAD_REQUEST', kind: 'skip' });
    return json(res, 200, await login.pollQr(key));
  }

  // 只认本机回环的 Host。不校验的话，攻击者可以让自己控制的域名解析到 127.0.0.1，
  // 再诱导浏览器访问 http://evil.com:<port>/，从而读到本机的歌单与登录态（DNS rebinding）。
  // listen 本来就只绑 127.0.0.1，Electron 与 npm run web 用的都是 127.0.0.1，不会误伤。
  const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

  // 注意别和上面的 hostAllowed(hostname, list) 重名：同作用域里同名函数声明会互相覆盖。
  function isLoopbackHost(req: http.IncomingMessage): boolean {
    const raw = (req.headers.host || '').trim();
    if (!raw) return false;
    // IPv6 形式是 [::1]:port，不能按最后一个冒号切
    const hostname = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.split(':')[0];
    return ALLOWED_HOSTS.has(hostname);
  }

  const server = http.createServer(async (req, res) => {
    if (!isLoopbackHost(req)) return json(res, 403, { error: '非法 Host', code: 'BAD_REQUEST', kind: 'skip' });
    const u = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    try {
      switch (u.pathname) {
        case '/api/categories':
          return json(res, 200, { items: categories.listCategories() });
        case '/api/login/qrcode':
          return json(res, 200, await login.createQr());
        case '/api/login/poll':
          return await apiLoginPoll(req, res, u);
        case '/api/login/status':
          return await apiLoginStatus(req, res);
        case '/api/feed':
          return await apiFeed(req, res, u);
        case '/api/playlists':
          return await apiPlaylists(req, res, u);
        case '/api/for-you':
          return await apiForYou(req, res, u);
        case '/api/search':
          return await apiSearch(req, res, u);
        case '/api/season':
          return await apiSeason(req, res, u);
        case '/api/track':
          return await apiTrack(req, res, u);
        case '/api/chapters':
          return await apiChapters(req, res, u);
        case '/api/resolve': {
          const bvid = u.searchParams.get('bvid');
          if (!bvid) return json(res, 400, { error: '缺少 bvid 参数' });
          if (!BVID_RE.test(bvid)) return json(res, 400, BAD_BVID);
          const info = await bili.getVideoInfo(bvid, cookieOf(req));
          return json(res, 200, {
            bvid: info.bvid,
            cid: info.cid,
            title: info.title,
            author: info.owner?.name || '',
            pic: bili.normalizePic(info.pic),
            duration: info.duration || 0,
            season: info.ugc_season ? { title: info.ugc_season.title, epCount: info.ugc_season.ep_count } : null,
          });
        }
        case '/api/logout':
          if (req.method !== 'POST') return json(res, 405, { error: '不支持的请求方法' });
          return json(res, 200, { ok: true, cleared: clearAudioCookie(cookieOf(req)) });
        case '/api/skins':
          if (req.method !== 'GET') return json(res, 405, { error: '不支持的请求方法' });
          return json(res, 200, { skins: listSkinEntries() });
        case '/api/skins/export': {
          if (req.method !== 'GET') return json(res, 405, { error: '不支持的请求方法' });
          const id = u.searchParams.get('id') || '';
          if (!SKIN_ID_RE.test(id) || id === 'default') return json(res, 400, { error: '皮肤 id 不合法' });
          const dir = fs.existsSync(userSkinDir(id)) ? userSkinDir(id) : builtinSkinDir(id);
          const files: Record<string, Buffer> = {};
          for (const f of ['skin.json', 'style.css', 'preview.png'] as const) {
            const full = path.join(dir, f);
            if (f !== 'skin.json' && !fs.existsSync(full)) continue;
            try { files[`${id}/${f}`] = fs.readFileSync(full); } catch { return json(res, 404, { error: '皮肤不存在' }); }
          }
          if (!fs.existsSync(path.join(dir, 'skin.json'))) return json(res, 404, { error: '皮肤不存在' });
          const zip = skins.buildZip(files);
          res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zip.length, 'Cache-Control': 'no-store',
            'Content-Disposition': `attachment; filename="tingchao-skin-${id}.zip"` });
          return res.end(zip);
        }
        case '/api/skins/import':
          if (req.method !== 'POST') return json(res, 405, { error: '不支持的请求方法' });
          return await apiSkinImport(req, res);
        case '/api/skins/delete':
          if (req.method !== 'POST') return json(res, 405, { error: '不支持的请求方法' });
          return await apiSkinDelete(req, res);
        case '/audio':
          return await proxyAudio(req, res, u, req.method === 'HEAD');
        case '/image':
          return await proxyImage(req, res, u);
        default:
          if (req.method === 'GET' || req.method === 'HEAD') {
            // 皮肤文件：theme.css 由清单生成；style.css / preview.png 用户皮肤在数据目录，内置皮肤走 public/skins
            const sm = /^\/skins\/([a-z0-9][a-z0-9-]{1,39})\/(theme\.css|style\.css|preview\.png)$/.exec(u.pathname);
            if (sm) {
              const [, id, file] = sm;
              const dir = fs.existsSync(userSkinDir(id)) ? userSkinDir(id) : builtinSkinDir(id);
              if (file === 'theme.css') {
                let manifest: skins.SkinManifest | null = null;
                try { manifest = skins.validateManifest(JSON.parse(fs.readFileSync(path.join(dir, 'skin.json'), 'utf8'))).manifest; } catch { /* 按 404 处理 */ }
                if (!manifest) return json(res, 404, { error: '皮肤不存在' });
                const body = skins.themeCss(manifest);
                res.writeHead(200, { 'Content-Type': MIME['.css'], 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
                return res.end(body);
              }
              const type = file === 'style.css' ? MIME['.css'] : MIME['.png'];
              if (sendSkinFile(res, path.join(dir, file), type)) return;
            }
            return serveStatic(res, u.pathname);
          }
          return json(res, 405, { error: '不支持的请求方法' });
      }
    } catch (err) {
      const payload = errorPayload(err);
      return json(res, statusFor(payload.code), payload);
    }
  });

  return server;
}
