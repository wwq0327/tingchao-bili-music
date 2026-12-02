'use strict';

// @ts-check

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const cache = require('./cache');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';
const API = 'https://api.bilibili.com';

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
];

// 音质档位。id 是 B 站的音频流编号，rank 只决定「最高可用」的顺序。
// 标称码率不可信：实测 30232（标称 132k）只有 63k，低于 30216 的 66k，所以它不作主动候选。
const QUALITY_TIERS = [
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

let navCache = null;

// 结构化错误。kind 决定前端怎么处理：
//   skip  —— 这条内容确定不能播（已删、充电专属、无音轨），自动下一首
//   retry —— 临时性问题（风控、网络、CDN），原地提示，等会再试
class BiliError extends Error {
  constructor(message, { code = 'UPSTREAM', kind = 'retry' } = {}) {
    super(message);
    this.name = 'BiliError';
    this.code = code;
    this.kind = kind;
  }
}

// 把 B 站业务码翻译成 (code, kind)。只认确定性信号，拿不准的一律 retry。
function classifyCode(code, { paywall = 'VIDEO_PAYWALL', unavailable = 'VIDEO_UNAVAILABLE' } = {}) {
  const c = Number(code);
  if (c === -412 || c === -352) return { code: 'RATE_LIMITED', kind: 'retry' };
  if (c === -404 || c === 62002 || c === 62012) return { code: 'VIDEO_GONE', kind: 'skip' };
  if (c === -403 || c === -10403 || c === -185) return { code: paywall, kind: 'skip' };
  if (c === -400) return { code: unavailable, kind: 'skip' };
  return { code: 'UPSTREAM', kind: 'retry' };
}

function isCompilation(info, { requireTitle = false } = {}) {
  if (!info || !(info.duration >= COMPILATION_MIN_SEC)) return false;
  if (requireTitle && !COMPILATION_TITLE.test(String(info.title || ''))) return false;
  return true;
}

// B 站的 gaia 风控认设备指纹。没有 buvid3 时，匿名搜索前几次能过，
// 之后稳定返回 v_voucher（code 仍是 0，data 里只有挑战票据）。
// 因此首次运行取一次 buvid 并落盘，之后所有请求都带上。
const DEVICE_FILE = path.join(__dirname, '..', 'device.json');
let deviceCookie = null;
let deviceLoading = null;

function readDeviceFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(DEVICE_FILE, 'utf8'));
    if (raw?.cookie) return raw.cookie;
  } catch { /* 首次运行没有文件，正常 */ }
  return null;
}

function writeDeviceFile(cookie) {
  try {
    fs.writeFileSync(DEVICE_FILE, JSON.stringify({ cookie, createdAt: new Date().toISOString() }, null, 2));
  } catch { /* 目录不可写时退化为内存态，不影响本次运行 */ }
}

async function ensureDevice() {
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

async function refreshDevice() {
  deviceCookie = null;
  try { fs.unlinkSync(DEVICE_FILE); } catch { /* 没有就算了 */ }
  navCache = null;
  return ensureDevice();
}

// 发请求并返回 Response 本体（调用方自己读 body 或 Set-Cookie）。不合并设备 Cookie。
async function httpFetch(url, { cookie = '', timeout = 15000, headers = {} } = {}) {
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

async function httpGetRaw(url, opts = {}) {
  const res = await httpFetch(url, opts);
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
  return text;
}

async function httpGet(url, opts = {}) {
  let device = '';
  try { device = await ensureDevice(); } catch { /* 取不到就匿名请求 */ }
  const merged = [device, opts.cookie].filter(Boolean).join('; ');
  return httpGetRaw(url, { ...opts, cookie: merged });
}

async function httpGetJson(url, opts) {
  return JSON.parse(await httpGet(url, opts));
}

function formatError(json) {
  const map = {
    '-412': '请求被风控拦截，建议补充 Cookie 或降低请求频率',
    '-352': '风控校验失败，请稍后重试或补充 Cookie',
    '-403': '访问被拒绝，视频可能已删除或需要登录',
    '-400': '参数错误，检查 BV 号是否正确',
    '-404': '视频不存在',
  };
  return map[String(json.code)] || json.message || '未知错误';
}

async function getWbiKeys(cookie) {
  if (navCache && Date.now() - navCache.ts < 3600000) return navCache.keys;
  const json = await httpGetJson(`${API}/x/web-interface/nav`, { cookie });
  // 未登录时 code=-101，但 wbi_img 仍有效，不能按 code 判失败。
  const wbi = json.data?.wbi_img;
  if (!wbi?.img_url || !wbi?.sub_url) throw new Error(`nav 接口失败：${formatError(json)}`);
  const keys = {
    imgKey: wbi.img_url.slice(wbi.img_url.lastIndexOf('/') + 1).split('.')[0],
    subKey: wbi.sub_url.slice(wbi.sub_url.lastIndexOf('/') + 1).split('.')[0],
  };
  navCache = { ts: Date.now(), keys };
  return keys;
}

function getMixinKey(imgKey, subKey) {
  const raw = imgKey + subKey;
  return MIXIN_KEY_ENC_TAB.map((i) => raw[i] || '').join('').slice(0, 32);
}

async function signParams(params, cookie) {
  const { imgKey, subKey } = await getWbiKeys(cookie);
  const mixinKey = getMixinKey(imgKey, subKey);
  const entries = Object.entries(params)
    .filter(([k]) => k !== 'w_rid' && k !== 'wts')
    .map(([k, v]) => [k, String(v).replace(/[!'()*]/g, '')])
    .sort((a, b) => a[0].localeCompare(b[0]));
  entries.push(['wts', Math.floor(Date.now() / 1000)]);
  const query = entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  const wRid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

function normalizePic(pic) {
  const s = String(pic || '');
  if (!s) return '';
  if (s.startsWith('//')) return `https:${s}`;
  return s.replace(/^http:/, 'https:');
}

// B 站给没设置封面的合集返回一张官方占位图，不如视频自己的封面。
function isDefaultCover(pic) {
  return /viedeo_material_default|_default\.png/i.test(String(pic || ''));
}

function coverOf(seasonCover, fallback) {
  const c = normalizePic(seasonCover);
  return c && !isDefaultCover(c) ? c : normalizePic(fallback);
}

function parseDuration(input) {
  if (typeof input === 'number') return input;
  const s = String(input || '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function stripHtml(text) {
  const plain = String(text || '').replace(/<[^>]+>/g, '');
  return decodeEntities(plain).trim();
}

// B 站标题里会带 &amp; / &quot; / &#39; 这类实体，只去标签会原样显示在卡片上。
const HTML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (raw, body) => {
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
function cookieTag(cookie) {
  if (!cookie) return 'anon';
  return crypto.createHash('sha1').update(String(cookie)).digest('hex').slice(0, 8);
}

async function getVideoInfo(bvid, cookie = '') {
  return cache.wrap(`view:${bvid}:${cookieTag(cookie)}`, 10 * 60 * 1000, async () => {
    const url = `${API}/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
    let json = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      json = await httpGetJson(url, { cookie }).catch((err) => ({ code: -1, message: err.message }));
      if (!isRiskControl(json)) break;
      await sleep(300 + attempt * 350);
    }
    if (json.code !== 0) {
      // 网络层失败时 json 是 { code: -1, message }，属于临时错误。
      const cls = json.code === -1 ? { code: 'NETWORK', kind: 'retry' } : classifyCode(json.code);
      throw new BiliError(`获取视频信息失败（${json.code}）：${formatError(json)}`, cls);
    }
    return json.data;
  });
}

async function getPlayInfo(bvid, cid, cookie = '') {
  let lastError = null;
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
      if (json.code === 0 && json.data) return json.data;
      lastError = json;
      if (!isRiskControl(json)) break;
    } catch (err) {
      lastError = { code: -1, message: err.message };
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
  let json;
  try {
    json = await httpGetJson(fallback, { cookie });
  } catch (err) {
    throw new BiliError(`获取播放地址失败：${err.message}`, { code: 'NETWORK', kind: 'retry' });
  }
  if (json.code !== 0) {
    const detail = lastError?.message ? `；新版接口：${lastError.message}` : '';
    const cls = isRiskControl(json) ? { code: 'RATE_LIMITED', kind: 'retry' } : classifyCode(json.code, { unavailable: 'NO_AUDIO_TRACK' });
    throw new BiliError(`获取播放地址失败（${json.code}）：${formatError(json)}${detail}`, cls);
  }
  return json.data;
}

function qualityInfo(audio) {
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
function pickAudio(playInfo, mode = 'auto') {
  const raw = playInfo?.dash?.audio || [];
  if (!raw.length) return null;
  const byId = new Map();
  for (const a of raw) {
    const current = byId.get(a.id);
    if (!current || (a.bandwidth || 0) > (current.bandwidth || 0)) byId.set(a.id, a);
  }
  const items = [...byId.values()].map((a) => ({ audio: a, q: qualityInfo(a) }));
  const byRankDesc = [...items].sort((x, y) => y.q.rank - x.q.rank || (y.audio.bandwidth || 0) - (x.audio.bandwidth || 0));
  const byBwAsc = [...items].sort((x, y) => (x.audio.bandwidth || 0) - (y.audio.bandwidth || 0));
  const tier = (id) => items.find((x) => x.audio.id === id);

  let chosen;
  if (mode === 'low') chosen = tier(TIER_LOW) || byBwAsc[0];
  else if (mode === 'standard') chosen = tier(TIER_STANDARD) || byRankDesc[0];
  else chosen = byRankDesc[0];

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

function isRiskControl(json) {
  return json?.code === -412 || json?.code === -352 || Boolean(json?.data?.v_voucher);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function signedSearch(params, cookie) {
  const query = await signParams(params, cookie);
  return httpGetJson(`${API}/x/web-interface/wbi/search/type?${query}`, { cookie });
}

async function searchVideos({ keyword, page = 1, pageSize = 20, order = 'totalrank', cookie = '' }) {
  const key = `search:${keyword}:${page}:${pageSize}:${order}:${cookieTag(cookie)}`;
  return cache.wrap(key, 5 * 60 * 1000, async () => {
    const params = { search_type: 'video', keyword, page, page_size: pageSize, order };

    // v_voucher 是概率性抽样挑战（实测同一设备连续请求会时通时不通），
    // 原样重试的成功率远高于更换设备标识。
    let json = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      json = await signedSearch(params, cookie).catch((err) => ({ code: -1, message: err.message }));
      if (!isRiskControl(json)) break;
      await sleep(350 + attempt * 400);
      if (attempt === 2) await refreshDevice().catch(() => {});
    }
    if (isRiskControl(json)) {
      throw new BiliError('搜索被 B 站风控拦截。稍等一分钟重试，或在「设置与数据」里扫码登录可显著降低概率', { code: 'RATE_LIMITED', kind: 'retry' });
    }
    if (json.code !== 0) throw new BiliError(`搜索失败（${json.code}）：${formatError(json)}`, classifyCode(json.code));

    const raw = (json.data?.result || []).filter((x) => x && x.bvid);
    return {
      items: raw.map((x) => ({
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

// 歌单有两种：真合集（ugc_season）和拼盘（一个长视频）。
// 先按合集拿；不是合集但时长够长，就按分 P 展开成「集数」，单 P 时附带章节。
async function getSeason(bvid, cookie = '') {
  return cache.wrap(`season:${bvid}:${cookieTag(cookie)}`, 30 * 60 * 1000, async () => {
    const info = await getVideoInfo(bvid, cookie);
    const season = info.ugc_season;
    if (season && Array.isArray(season.sections)) {
      const episodes = [];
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
          seasonId: season.id,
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

    const pages = Array.isArray(info.pages) && info.pages.length ? info.pages : [{ cid: info.cid, part: info.title, duration: info.duration }];
    const episodes = pages.map((p) => ({
      bvid,
      cid: p.cid,
      title: pages.length > 1 ? stripHtml(p.part || info.title) : stripHtml(info.title),
      pic: normalizePic(info.pic),
      duration: p.duration || info.page?.duration || info.duration || 0,
      author: info.owner?.name || '',
    }));
    return {
      kind: 'compilation',
      seedBvid: bvid,
      seasonId: `c:${bvid}`,
      title: stripHtml(info.title),
      cover: normalizePic(info.pic),
      author: info.owner?.name || '',
      intro: String(info.desc || '').slice(0, 400),
      epCount: episodes.length,
      duration: info.duration || 0,
      chapters: episodes.length === 1 ? await getChapters(bvid, episodes[0].cid, cookie) : [],
      episodes,
    };
  });
}

async function getChapters(bvid, cid, cookie = '') {
  try {
    const json = await httpGetJson(`${API}/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}`, { cookie });
    if (json.code !== 0) return [];
    return (json.data?.view_points || []).map((v) => ({
      from: v.from,
      to: v.to,
      title: String(v.content || '').trim(),
    })).filter((v) => v.title);
  } catch {
    return [];
  }
}

async function getRegionVideos({ rid = 3, pn = 1, ps = 30, cookie = '' } = {}) {
  let lastError = null;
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
      lastError = { code: -1, message: err.message };
    }
  }
  const cls = lastError?.code === -1 ? { code: 'NETWORK', kind: 'retry' } : classifyCode(lastError?.code);
  throw new BiliError(`获取分区列表失败（${lastError?.code ?? '未知'}）：${formatError(lastError || {})}`, cls);
}

function normalizeVideo(item) {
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

module.exports = {
  UA,
  REFERER,
  httpFetch,
  httpGet,
  httpGetJson,
  getDeviceCookie: () => ensureDevice().catch(() => ''),
  getVideoInfo,
  getPlayInfo,
  pickAudio,
  qualityInfo,
  QUALITY_TIERS,
  searchVideos,
  getSeason,
  getChapters,
  getRegionVideos,
  normalizeVideo,
  normalizePic,
  isDefaultCover,
  coverOf,
  parseDuration,
  formatError,
  cookieTag,
  BiliError,
  classifyCode,
  isCompilation,
  FNVAL,
  signParams,
};
