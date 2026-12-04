// B 站接口封装：WBI 签名、设备指纹、风控重试、音质档位、结构化错误。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as cache from './cache';
import { deviceFile } from './paths';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const API = 'https://api.bilibili.com';

// bvid 格式的唯一来源：路由校验、搜索结果过滤、导入清洗都走它，避免各处各写一套。
export const BVID_RE = /^BV[0-9A-Za-z]{10}$/;

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
];

export interface QualityTier {
  id: number;
  label: string;
  rank: number;
  note: string;
}

// 音质档位。id 是 B 站的音频流编号，rank 只用于固定档缺失时的并列兜底与「可用档位」的展示顺序。
// 档位顺序不等于音质高低：实测 30232（标称 132k）只有 63k，低于 30216 的 66k。
// 所以「最高可用」一律按接口返回的 bandwidth 择优，不按 rank。
const QUALITY_TIERS: QualityTier[] = [
  { id: 30216, label: '64k', rank: 1, note: '流畅' },
  { id: 30232, label: '132k', rank: 2, note: '标准' },
  { id: 30280, label: '192k', rank: 3, note: '较高' },
  { id: 30250, label: '杜比', rank: 4, note: '杜比全景声' },
  { id: 30251, label: 'Hi-Res', rank: 5, note: '无损' },
];
const TIER_LOW = 30216;
const TIER_STANDARD = 30280;

// fnval 位标志：16=DASH，64=HDR 可选，128=4K，256=杜比音效，512=杜比全景声，1024=8K，2048=AV1。
// 4096=Hi-Res 无损：匿名请求会被 -400 拒绝（实测），所以只在带登录 Cookie 时追加，失败再退回。
const FNVAL = 16 | 64 | 128 | 256 | 512 | 1024 | 2048;
const FNVAL_HIRES = FNVAL | 4096;

// 拼盘：单视频装几十首歌。判定门槛是时长，标题只用于推荐位筛选。
const COMPILATION_MIN_SEC = 1800;
const COMPILATION_TITLE = /连播|精选|合集|歌单|合辑|串烧|小时|合集合|纯享|歌单|mix|playlist|hours?/i;

export type ErrorKind = 'skip' | 'retry';

export type QualityMode = 'auto' | 'standard' | 'low' | string;

export interface BiliErrorOptions {
  code?: string;
  kind?: ErrorKind;
}

// 结构化错误。kind 决定前端怎么处理：
//   skip  —— 这条内容确定不能播（已删、充电专属、无音轨），自动下一首
//   retry —— 临时性问题（风控、网络、CDN），原地提示，等会再试
export class BiliError extends Error {
  code: string;
  kind: ErrorKind;

  constructor(message: string, options: BiliErrorOptions = {}) {
    super(message);
    this.name = 'BiliError';
    this.code = options.code || 'UPSTREAM';
    this.kind = options.kind || 'retry';
  }
}

interface Classified {
  code: string;
  kind: ErrorKind;
}

// 把 B 站业务码翻译成 (code, kind)。只认确定性信号，拿不准的一律 retry。
function classifyCode(
  code: number | string,
  options: { paywall?: string; unavailable?: string } = {},
): Classified {
  const { paywall = 'VIDEO_PAYWALL', unavailable = 'VIDEO_UNAVAILABLE' } = options;
  const c = Number(code);
  if (c === -412 || c === -352) return { code: 'RATE_LIMITED', kind: 'retry' };
  if (c === -404 || c === 62002 || c === 62012) return { code: 'VIDEO_GONE', kind: 'skip' };
  if (c === -403 || c === -10403 || c === -185) return { code: paywall, kind: 'skip' };
  if (c === -400) return { code: unavailable, kind: 'skip' };
  return { code: 'UPSTREAM', kind: 'retry' };
}

function isCompilation(
  info: VideoInfo | null | undefined,
  options: { requireTitle?: boolean } = {},
): boolean {
  const { requireTitle = false } = options;
  if (!info || !(info.duration >= COMPILATION_MIN_SEC)) return false;
  if (requireTitle && !COMPILATION_TITLE.test(String(info.title || ''))) return false;
  return true;
}

// B 站的 gaia 风控认设备指纹。没有 buvid3 时，匿名搜索前几次能过，
// 之后稳定返回 v_voucher（code 仍是 0，data 里只有挑战票据）。
// 因此首次运行取一次 buvid 并落盘，之后所有请求都带上。
let deviceCookie: string | null = null;
let deviceLoading: Promise<string> | null = null;

function readDeviceFile(): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(deviceFile(), 'utf8'));
    if (raw?.cookie) return raw.cookie;
  } catch { /* 首次运行没有文件，正常 */ }
  return null;
}

function writeDeviceFile(cookie: string): void {
  try {
    const file = deviceFile();
    // 权限与同目录的 credentials.json 一致（0600）。writeFileSync 的 mode 只在创建时生效，
    // 所以对已存在的文件要补一次 chmod，否则老用户升级后权限不会变。
    fs.writeFileSync(file, JSON.stringify({ cookie, createdAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* 某些文件系统不支持，忽略 */ }
  } catch { /* 目录不可写时退化为内存态，不影响本次运行 */ }
}

async function ensureDevice(): Promise<string> {
  if (deviceCookie) return deviceCookie;
  if (deviceLoading) return deviceLoading;
  deviceLoading = (async () => {
    const cached = readDeviceFile();
    if (cached) {
      deviceCookie = cached;
      return deviceCookie;
    }
    // httpGetRaw 返回的是文本，必须自己解析；用 httpGetJson 会回头调用 ensureDevice，形成死循环。
    const json = JSON.parse(await httpGetRaw(`${API}/x/frontend/finger/spi`));
    const b3 = json?.data?.b_3;
    const b4 = json?.data?.b_4;
    if (!b3) throw new Error('无法获取设备标识（buvid3）');
    deviceCookie = `buvid3=${b3}${b4 ? `; buvid4=${b4}` : ''}`;
    writeDeviceFile(deviceCookie);
    return deviceCookie;
  })();
  try {
    return await deviceLoading;
  } finally {
    deviceLoading = null;
  }
}

async function refreshDevice(): Promise<string> {
  deviceCookie = null;
  try { fs.unlinkSync(deviceFile()); } catch { /* 没有就算了 */ }
  navCache = null;
  return ensureDevice();
}

export interface HttpOptions {
  cookie?: string;
  timeout?: number;
  headers?: Record<string, string>;
}

// 发请求并返回 Response 本体（调用方自己读 body 或 Set-Cookie）。不合并设备 Cookie。
export async function httpFetch(url: string, options: HttpOptions = {}): Promise<Response> {
  const { cookie = '', timeout = 15000, headers = {} } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': UA,
        'Referer': REFERER,
        'Origin': 'https://www.bilibili.com',
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function httpGetRaw(url: string, opts: HttpOptions = {}): Promise<string> {
  const res = await httpFetch(url, opts);
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
  return text;
}

export async function httpGet(url: string, opts: HttpOptions = {}): Promise<string> {
  let device = '';
  try { device = await ensureDevice(); } catch { /* 取不到就匿名请求 */ }
  const merged = [device, opts.cookie].filter(Boolean).join('; ');
  return httpGetRaw(url, { ...opts, cookie: merged });
}

export async function httpGetJson(url: string, opts?: HttpOptions): Promise<any> {
  return JSON.parse(await httpGet(url, opts));
}

function formatError(json: any): string {
  const map: Record<string, string> = {
    '-412': '请求被风控拦截，建议补充 Cookie 或降低请求频率',
    '-352': '风控校验失败，请稍后重试或补充 Cookie',
    '-403': '访问被拒绝，视频可能已删除或需要登录',
    '-400': '参数错误，检查 BV 号是否正确',
    '-404': '视频不存在',
  };
  return map[String(json.code)] || json.message || '未知错误';
}

interface WbiKeys {
  imgKey: string;
  subKey: string;
}

let navCache: { ts: number; keys: WbiKeys } | null = null;

async function getWbiKeys(cookie: string): Promise<WbiKeys> {
  if (navCache && Date.now() - navCache.ts < 3600000) return navCache.keys;
  const json = await httpGetJson(`${API}/x/web-interface/nav`, { cookie });
  // 未登录时 code=-101，但 wbi_img 仍有效，不能按 code 判失败。
  const wbi = json.data?.wbi_img;
  if (!wbi?.img_url || !wbi?.sub_url) throw new Error(`nav 接口失败：${formatError(json)}`);
  const keys: WbiKeys = {
    imgKey: wbi.img_url.slice(wbi.img_url.lastIndexOf('/') + 1).split('.')[0],
    subKey: wbi.sub_url.slice(wbi.sub_url.lastIndexOf('/') + 1).split('.')[0],
  };
  navCache = { ts: Date.now(), keys };
  return keys;
}

function getMixinKey(imgKey: string, subKey: string): string {
  const raw = imgKey + subKey;
  return MIXIN_KEY_ENC_TAB.map((i) => raw[i] || '').join('').slice(0, 32);
}

export async function signParams(
  params: Record<string, string | number>,
  cookie: string,
): Promise<string> {
  const { imgKey, subKey } = await getWbiKeys(cookie);
  const mixinKey = getMixinKey(imgKey, subKey);
  const entries: [string, string][] = Object.entries(params)
    .filter(([k]) => k !== 'w_rid' && k !== 'wts')
    .map(([k, v]) => [k, String(v).replace(/[!'()*]/g, '')]);
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  entries.push(['wts', String(Math.floor(Date.now() / 1000))]);
  const query = entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  const wRid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

export function normalizePic(pic: unknown): string {
  const s = String(pic || '');
  if (!s) return '';
  if (s.startsWith('//')) return `https:${s}`;
  return s.replace(/^http:/, 'https:');
}

// B 站给没设置封面的合集返回一张官方占位图，不如视频自己的封面。
export function isDefaultCover(pic: unknown): boolean {
  return /viedeo_material_default|_default\.png/i.test(String(pic || ''));
}

export function coverOf(seasonCover: unknown, fallback: unknown): string {
  const c = normalizePic(seasonCover);
  return c && !isDefaultCover(c) ? c : normalizePic(fallback);
}

export function parseDuration(input: number | string | null | undefined): number {
  if (typeof input === 'number') return input;
  const s = String(input || '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function stripHtml(text: unknown): string {
  const plain = String(text || '').replace(/<[^>]+>/g, '');
  return decodeEntities(plain).trim();
}

// B 站标题里会带 &amp; / &quot; / &#39; 这类实体，只去标签会原样显示在卡片上。
const HTML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: unknown): string {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (raw, body: string) => {
    const name = body.toLowerCase();
    if (name.startsWith('#')) {
      const code = name.startsWith('#x') ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return raw;
      try { return String.fromCodePoint(code); } catch { return raw; }
    }
    return Object.prototype.hasOwnProperty.call(HTML_ENTITIES, name) ? HTML_ENTITIES[name] : raw;
  });
}

// 缓存 key 的身份指纹。匿名与登录必须分开，否则扫码后仍读到匿名结果。
// 只取 hash 前 8 位，不把 SESSDATA 写进 key（key 可能出现在调试输出里）。
export function cookieTag(cookie: string | null | undefined): string {
  if (!cookie) return 'anon';
  return crypto.createHash('sha1').update(String(cookie)).digest('hex').slice(0, 8);
}

// ---------- B 站响应结构（只声明用到的字段，其余留空） ----------

export interface Owner {
  name?: string;
  mid?: number | string;
}

export interface PageRef {
  cid: number;
  part?: string;
  duration?: number;
}

export interface SeasonEpisode {
  bvid: string;
  cid: number;
  title: string;
  pic: string;
  duration: number;
  author: string;
}

export interface VideoInfo {
  bvid: string;
  cid: number;
  title: string;
  pic: string;
  duration: number;
  desc?: string;
  owner?: Owner;
  pages?: PageRef[];
  page?: { duration?: number };
  ugc_season?: {
    id?: number;
    title?: string;
    cover?: string;
    intro?: string;
    ep_count?: number;
    sections?: Array<{ episodes?: Array<{ bvid: string; cid: number; title?: string; arc?: { title?: string; pic?: string; duration?: number | string; author?: Owner } }> }>;
  };
}

export interface AudioStream {
  id: number;
  baseUrl: string;
  backupUrl?: string[];
  bandwidth?: number;
  mimeType?: string;
}

export interface PlayInfo {
  dash?: { audio?: AudioStream[] };
}

export interface QualityInfo {
  id: number;
  label: string;
  note: string;
  rank: number;
  kbps: number;
}

export interface AudioSelection {
  baseUrl: string;
  backupUrl: string[];
  bandwidth: number;
  mimeType: string;
  id: number;
  quality: QualityInfo;
  available: QualityInfo[];
}

export interface SearchItem {
  bvid: string;
  title: string;
  author: string;
  pic: string;
  duration: number;
  views: number;
  pubdate: number;
}

export interface SearchResult {
  items: SearchItem[];
  numResults: number;
  numPages: number;
  page: number;
}

export interface Chapter {
  from: number;
  to: number;
  title: string;
}

export interface SeasonResult {
  /** season=真合集 / pages=分 P 歌单 / compilation=单 P 长视频拼盘（靠章节切分）。 */
  kind: 'season' | 'pages' | 'compilation';
  seedBvid: string;
  seasonId: string | number;
  title: string;
  cover: string;
  author: string;
  intro: string;
  epCount: number;
  duration?: number;
  chapters?: Chapter[];
  episodes: SeasonEpisode[];
}

export interface RegionArchive {
  bvid: string;
  title: string;
  pic?: string;
  duration?: number | string;
  owner?: Owner;
  stat?: { view?: number };
  cid?: number;
}

export interface NormalizedVideo {
  bvid: string;
  title: string;
  author: string;
  pic: string;
  duration: number;
  views: number;
  cid?: number;
}

export async function getVideoInfo(bvid: string, cookie = ''): Promise<VideoInfo> {
  return cache.wrap(`view:${bvid}:${cookieTag(cookie)}`, 10 * 60 * 1000, async () => {
    const url = `${API}/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
    let json: any = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      json = await httpGetJson(url, { cookie }).catch((err: Error) => ({ code: -1, message: err.message }));
      if (!isRiskControl(json)) break;
      await sleep(300 + attempt * 350);
    }
    if (json.code !== 0) {
      // 网络层失败时 json 是 { code: -1, message }，属于临时错误。
      const cls: Classified = json.code === -1 ? { code: 'NETWORK', kind: 'retry' } : classifyCode(json.code);
      throw new BiliError(`获取视频信息失败（${json.code}）：${formatError(json)}`, cls);
    }
    return json.data as VideoInfo;
  });
}

export async function getPlayInfo(bvid: string, cid: number | string, cookie = ''): Promise<PlayInfo> {
  let lastError: any = null;
  const fnvals = /SESSDATA/.test(cookie) ? [FNVAL_HIRES, FNVAL] : [FNVAL];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const query = await signParams({
        bvid,
        cid,
        qn: 127,
        fnval: fnvals[Math.min(attempt, fnvals.length - 1)],
        fnver: 0,
        fourk: 1,
      }, cookie);
      const json = await httpGetJson(`${API}/x/player/wbi/playurl?${query}`, { cookie });
      if (json.code === 0 && json.data) return json.data as PlayInfo;
      lastError = json;
      if (!isRiskControl(json)) break;
    } catch (err) {
      lastError = { code: -1, message: err instanceof Error ? err.message : String(err) };
      break;
    }
    await sleep(350 + attempt * 400);
  }
  const fallback = `${API}/x/player/playurl?${new URLSearchParams({
    bvid,
    cid: String(cid),
    qn: '127',
    fnval: String(FNVAL),
    fnver: '0',
    fourk: '1',
  })}`;
  let json: any;
  try {
    json = await httpGetJson(fallback, { cookie });
  } catch (err) {
    throw new BiliError(`获取播放地址失败：${err instanceof Error ? err.message : String(err)}`, { code: 'NETWORK', kind: 'retry' });
  }
  if (json.code !== 0) {
    const detail = lastError?.message ? `；新版接口：${lastError.message}` : '';
    const cls: Classified = isRiskControl(json)
      ? { code: 'RATE_LIMITED', kind: 'retry' }
      : classifyCode(json.code, { unavailable: 'NO_AUDIO_TRACK' });
    throw new BiliError(`获取播放地址失败（${json.code}）：${formatError(json)}${detail}`, cls);
  }
  return json.data as PlayInfo;
}

export function qualityInfo(audio: AudioStream): QualityInfo {
  const tier = QUALITY_TIERS.find((t) => t.id === audio.id);
  const kbps = Math.round((audio.bandwidth || 0) / 1000);
  return {
    id: audio.id,
    label: tier ? tier.label : `${kbps}k`,
    note: tier ? tier.note : '',
    rank: tier ? tier.rank : 0,
    kbps,
  };
}

// mode: auto=最高可用 / standard=固定 30280 / low=固定 30216。
// 固定档缺失时退到码率相邻的档：standard 退到最高，low 退到最低。
// 「最高」按实测 bandwidth 排序，bandwidth 相同或缺失时才按 rank。
export function pickAudio(playInfo: PlayInfo | null | undefined, mode: QualityMode = 'auto'): AudioSelection | null {
  const raw = playInfo?.dash?.audio || [];
  if (!raw.length) return null;
  const byId = new Map<number, AudioStream>();
  for (const a of raw) {
    const current = byId.get(a.id);
    if (!current || (a.bandwidth || 0) > (current.bandwidth || 0)) byId.set(a.id, a);
  }
  const items = [...byId.values()].map((a) => ({ audio: a, q: qualityInfo(a) }));
  const byRankDesc = [...items].sort((x, y) => y.q.rank - x.q.rank || (y.audio.bandwidth || 0) - (x.audio.bandwidth || 0));
  const byBwDesc = [...items].sort((x, y) => (y.audio.bandwidth || 0) - (x.audio.bandwidth || 0) || y.q.rank - x.q.rank);
  const byBwAsc = [...items].sort((x, y) => (x.audio.bandwidth || 0) - (y.audio.bandwidth || 0));
  const tier = (id: number) => items.find((x) => x.audio.id === id);

  let chosen;
  if (mode === 'low') chosen = tier(TIER_LOW) || byBwAsc[0];
  else if (mode === 'standard') chosen = tier(TIER_STANDARD) || byBwDesc[0];
  else chosen = byBwDesc[0];

  return {
    baseUrl: chosen.audio.baseUrl,
    backupUrl: chosen.audio.backupUrl || [],
    bandwidth: chosen.audio.bandwidth || 0,
    mimeType: chosen.audio.mimeType || 'audio/mp4',
    id: chosen.audio.id,
    quality: chosen.q,
    available: byRankDesc.map((x) => x.q),
  };
}

function isRiskControl(json: any): boolean {
  return json?.code === -412 || json?.code === -352 || Boolean(json?.data?.v_voucher);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function signedSearch(params: Record<string, string | number>, cookie: string): Promise<any> {
  const query = await signParams(params, cookie);
  return httpGetJson(`${API}/x/web-interface/wbi/search/type?${query}`, { cookie });
}

export interface SearchOptions {
  keyword: string;
  page?: number;
  pageSize?: number;
  order?: string;
  cookie?: string;
}

export async function searchVideos(options: SearchOptions): Promise<SearchResult> {
  const { keyword, page = 1, pageSize = 20, order = 'totalrank', cookie = '' } = options;
  const key = `search:${keyword}:${page}:${pageSize}:${order}:${cookieTag(cookie)}`;
  return cache.wrap(key, 5 * 60 * 1000, async () => {
    const params = { search_type: 'video', keyword, page, page_size: pageSize, order };

    // v_voucher 是概率性抽样挑战（实测同一设备连续请求会时通时不通），
    // 原样重试的成功率远高于更换设备标识。
    let json: any = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      json = await signedSearch(params, cookie).catch((err: Error) => ({ code: -1, message: err.message }));
      if (!isRiskControl(json)) break;
      await sleep(350 + attempt * 400);
      if (attempt === 2) await refreshDevice().catch(() => {});
    }
    if (isRiskControl(json)) {
      throw new BiliError('搜索被 B 站风控拦截。稍等一分钟重试，或在「设置与数据」里扫码登录可显著降低概率', { code: 'RATE_LIMITED', kind: 'retry' });
    }
    if (json.code !== 0) throw new BiliError(`搜索失败（${json.code}）：${formatError(json)}`, classifyCode(json.code));

    // 只认格式合法的 bvid：畸形值流到前端会被拼进 CSS 选择器，抛 SyntaxError 会中断整条渲染链路。
    const raw = (json.data?.result || []).filter((x: any) => x && typeof x.bvid === 'string' && BVID_RE.test(x.bvid));
    return {
      items: raw.map((x: any) => ({
        bvid: x.bvid,
        title: stripHtml(x.title),
        author: x.author || x.uname || '',
        pic: normalizePic(x.pic),
        duration: parseDuration(x.duration),
        views: x.play || 0,
        pubdate: x.pubdate || 0,
      })),
      numResults: json.data?.numResults || 0,
      numPages: json.data?.numPages || 0,
      page,
    };
  });
}

// 歌单有三种：真合集（ugc_season）、分 P 歌单（一个视频多个分 P，每 P 一首歌）、
// 单 P 长视频拼盘（只能靠 UP 主的章节切分）。
// 先按合集拿；不是合集但时长够长，就按分 P 展开成「集数」，单 P 时附带章节。
export async function getSeason(bvid: string, cookie = ''): Promise<SeasonResult | null> {
  return cache.wrap(`season:${bvid}:${cookieTag(cookie)}`, 30 * 60 * 1000, async () => {
    const info = await getVideoInfo(bvid, cookie);
    const season = info.ugc_season;
    if (season && Array.isArray(season.sections)) {
      const episodes: SeasonEpisode[] = [];
      for (const section of season.sections) {
        for (const ep of section.episodes || []) {
          episodes.push({
            bvid: ep.bvid,
            cid: ep.cid,
            title: stripHtml(ep.arc?.title || ep.title),
            pic: normalizePic(ep.arc?.pic || season.cover),
            duration: parseDuration(ep.arc?.duration),
            author: ep.arc?.author?.name || info.owner?.name || '',
          });
        }
      }
      if (episodes.length) {
        return {
          kind: 'season',
          seedBvid: bvid,
          seasonId: season.id as number,
          title: stripHtml(season.title),
          cover: coverOf(season.cover, episodes[0].pic),
          author: info.owner?.name || '',
          intro: String(season.intro || '').slice(0, 400),
          epCount: season.ep_count || episodes.length,
          episodes,
        };
      }
    }
    if (!isCompilation(info)) return null;

    const pages: PageRef[] = Array.isArray(info.pages) && info.pages.length
      ? info.pages
      : [{ cid: info.cid, part: info.title, duration: info.duration }];
    const multi = pages.length > 1;
    const episodes = pages.map((p) => ({
      bvid,
      cid: p.cid,
      title: multi ? stripHtml(p.part || info.title) : stripHtml(info.title),
      pic: normalizePic(info.pic),
      duration: p.duration || info.page?.duration || info.duration || 0,
      author: info.owner?.name || '',
    }));
    return {
      // 分 P 的每一 P 都有独立标题与时长，展开后就是标准歌单；只有单 P 才算「整段播放」的拼盘。
      // seasonId 前缀保持 c: 不变——收藏歌单按它匹配，改前缀会让已收藏的歌单全部失配。
      kind: multi ? 'pages' : 'compilation',
      seedBvid: bvid,
      seasonId: `c:${bvid}`,
      title: stripHtml(info.title),
      cover: normalizePic(info.pic),
      author: info.owner?.name || '',
      intro: String(info.desc || '').slice(0, 400),
      epCount: episodes.length,
      duration: info.duration || 0,
      chapters: multi ? [] : await getChapters(bvid, episodes[0].cid, cookie),
      episodes,
    };
  });
}

export async function getChapters(bvid: string, cid: number | string, cookie = ''): Promise<Chapter[]> {
  try {
    const json = await httpGetJson(`${API}/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}`, { cookie });
    if (json.code !== 0) return [];
    return (json.data?.view_points || []).map((v: any) => ({
      from: v.from,
      to: v.to,
      title: String(v.content || '').trim(),
    })).filter((v: Chapter) => v.title);
  } catch {
    return [];
  }
}

// ---------- 个性化候选源 ----------

// 相关推荐：与某个视频内容相似的视频。实测（2026-12-04）匿名与登录都可用，
// 每次 40 条左右且几乎全是音乐分区，带 season_id（>0 即真合集）、owner.mid、tname。
// 同一 seed 连续两次结果不同——自带随机性，所以缓存只留 10 分钟，刷新才能换到新内容。
export interface RelatedItem {
  bvid: string;
  title: string;
  author: string;
  mid: string;
  pic: string;
  duration: number;
  views: number;
  seasonId: number;
  tname: string;
  rcmdReason: string;
}

export function relatedCacheKey(bvid: string, cookie = ''): string {
  return `related:${bvid}:${cookieTag(cookie)}`;
}

export async function getRelated(bvid: string, cookie = ''): Promise<RelatedItem[]> {
  return cache.wrap(relatedCacheKey(bvid, cookie), 10 * 60 * 1000, async () => {
    const url = `${API}/x/web-interface/archive/related?bvid=${encodeURIComponent(bvid)}`;
    const json = await httpGetJson(url, { cookie }).catch((err: Error) => ({ code: -1, message: err.message }));
    if (json.code !== 0) {
      const cls: Classified = json.code === -1 ? { code: 'NETWORK', kind: 'retry' } : classifyCode(json.code);
      throw new BiliError(`获取相关推荐失败（${json.code}）：${formatError(json)}`, cls);
    }
    // data 是数组，但偶尔会被序列化成以数字为键的对象，两种都收。
    const raw: any[] = Array.isArray(json.data) ? json.data : Object.values(json.data || {});
    return raw
      .filter((x) => x && typeof x.bvid === 'string' && BVID_RE.test(x.bvid))
      .map((x) => ({
        bvid: x.bvid,
        title: stripHtml(x.title),
        author: x.owner?.name || '',
        mid: x.owner?.mid ? String(x.owner.mid) : '',
        pic: normalizePic(x.pic),
        duration: parseDuration(x.duration),
        views: x.stat?.view || 0,
        seasonId: Number(x.season_id) || 0,
        tname: String(x.tname || ''),
        rcmdReason: String(x.rcmd_reason?.content || ''),
      }));
  });
}

// UP 主投稿。实测匿名请求稳定返回 -352 风控校验失败，**只有带 SESSDATA 才可用**，
// 所以未登录直接返回空数组，不去白打一次上游。
export interface SpaceVideo {
  bvid: string;
  title: string;
  author: string;
  mid: string;
  pic: string;
  duration: number;
  views: number;
  seasonId: number;
  created: number;
}

export function spaceCacheKey(mid: string, cookie = ''): string {
  return `space:${mid}:${cookieTag(cookie)}`;
}

export async function getSpaceVideos(mid: string, cookie = ''): Promise<SpaceVideo[]> {
  if (!/SESSDATA/.test(cookie)) return [];
  return cache.wrap(spaceCacheKey(mid, cookie), 30 * 60 * 1000, async () => {
    const query = await signParams({ mid, ps: 30, pn: 1, order: 'pubdate' }, cookie);
    const json = await httpGetJson(`${API}/x/space/wbi/arc/search?${query}`, { cookie })
      .catch((err: Error) => ({ code: -1, message: err.message }));
    if (json.code !== 0) {
      const cls: Classified = json.code === -1 ? { code: 'NETWORK', kind: 'retry' } : classifyCode(json.code);
      throw new BiliError(`获取 UP 主投稿失败（${json.code}）：${formatError(json)}`, cls);
    }
    const vlist: any[] = json.data?.list?.vlist || [];
    return vlist
      .filter((x) => x && typeof x.bvid === 'string' && BVID_RE.test(x.bvid))
      .map((x) => ({
        bvid: x.bvid,
        title: stripHtml(x.title),
        author: x.author || '',
        mid: x.mid ? String(x.mid) : String(mid),
        pic: normalizePic(x.pic),
        // length 是 "214:39" 这种字符串，parseDuration 已能处理。
        duration: parseDuration(x.length),
        views: x.play || 0,
        seasonId: Number(x.season_id) || 0,
        created: Number(x.created) || 0,
      }));
  });
}

export interface RegionOptions {
  rid?: number;
  pn?: number;
  ps?: number;
  cookie?: string;
}

export async function getRegionVideos(options: RegionOptions = {}): Promise<{ archives?: RegionArchive[] }> {
  const { rid = 3, pn = 1, ps = 30, cookie = '' } = options;
  let lastError: any = null;
  for (const url of [
    `${API}/x/web-interface/newlist?rid=${rid}&pn=${pn}&ps=${ps}`,
    `${API}/x/web-interface/dynamic/region?rid=${rid}&pn=${pn}&ps=${ps}`,
  ]) {
    // 每个地址单独兜底：网络错误也要换下一个地址，否则降级链只有一条腿。
    try {
      const json = await httpGetJson(url, { cookie });
      if (json.code === 0 && json.data) return json.data;
      lastError = json;
    } catch (err) {
      lastError = { code: -1, message: err instanceof Error ? err.message : String(err) };
    }
  }
  const cls: Classified = lastError?.code === -1 ? { code: 'NETWORK', kind: 'retry' } : classifyCode(lastError?.code);
  throw new BiliError(`获取分区列表失败（${lastError?.code ?? '未知'}）：${formatError(lastError || {})}`, cls);
}

export function normalizeVideo(item: RegionArchive): NormalizedVideo {
  return {
    bvid: item.bvid,
    title: stripHtml(item.title),
    author: item.owner?.name || '',
    pic: normalizePic(item.pic),
    duration: parseDuration(item.duration),
    views: item.stat?.view || 0,
    cid: item.cid,
  };
}

export function getDeviceCookie(): Promise<string> {
  return ensureDevice().catch(() => '');
}

export {
  UA,
  REFERER,
  QUALITY_TIERS,
  FNVAL,
  formatError,
  classifyCode,
  isCompilation,
  stripHtml,
};
