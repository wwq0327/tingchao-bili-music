'use strict';

// @ts-check

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const bili = require('./bili');
const cache = require('./cache');
const categories = require('./categories');
const login = require('./login');

const MIME = {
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
const IMAGE_HOSTS = ['hdslb.com', 'bilibili.com', 'biliimg.com'];

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

// 音轨地址登记表。<audio> 标签发不了自定义请求头，所以不能让 Cookie 走 URL；
// 改为 /api/track 发一个不透明 id，代理端按 id 查回真实地址和 Cookie。
const AUDIO_TTL = 6 * 60 * 60 * 1000;
const AUDIO_MAX = 300;
const audioRegistry = new Map();

function registerAudio(entry) {
  const id = crypto.randomBytes(12).toString('hex');
  audioRegistry.set(id, { ...entry, ts: Date.now() });
  if (audioRegistry.size > AUDIO_MAX) {
    const oldest = [...audioRegistry.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
    if (oldest) audioRegistry.delete(oldest[0]);
  }
  return `/audio?id=${id}`;
}

function lookupAudio(id) {
  const entry = audioRegistry.get(id);
  if (!entry) return null;
  if (Date.now() - entry.ts > AUDIO_TTL) { audioRegistry.delete(id); return null; }
  return entry;
}

// 退出登录后把已登记音轨上的凭证抹掉：当前曲目继续播，
// 但后续的 Range 请求不会再带着旧 SESSDATA 打上游。
function clearAudioCookie(cookie) {
  if (!cookie) return 0;
  let cleared = 0;
  for (const entry of audioRegistry.values()) {
    if (entry.cookie === cookie) { entry.cookie = ''; cleared += 1; }
  }
  return cleared;
}

function errorPayload(err) {
  if (err instanceof bili.BiliError) return { error: err.message, code: err.code, kind: err.kind };
  const msg = String(err?.message || err || '服务器内部错误');
  if (err?.name === 'AbortError' || /fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network/i.test(msg)) {
    return { error: '连接 B 站失败，请检查网络后重试', code: 'NETWORK', kind: 'retry' };
  }
  // 非业务错误不透传上游原文：可能含内部地址、请求参数或堆栈片段，只落日志。
  console.error('[server] 未归类错误:', err);
  return { error: '服务暂时不可用，请稍后重试', code: 'UPSTREAM', kind: 'retry' };
}

const BVID_RE = /^BV[0-9A-Za-z]{10}$/;
const CID_RE = /^\d{1,20}$/;
const BAD_BVID = { error: 'bvid 格式不正确', code: 'BAD_REQUEST', kind: 'skip' };
const BAD_CID = { error: 'cid 格式不正确', code: 'BAD_REQUEST', kind: 'skip' };

const STATUS_FOR = { RATE_LIMITED: 429, NETWORK: 502, UPSTREAM: 502, VIDEO_GONE: 404, VIDEO_PAYWALL: 403, VIDEO_UNAVAILABLE: 404, NO_AUDIO_TRACK: 404, NO_SEASON: 404 };
function statusFor(code, fallback = 500) { return STATUS_FOR[code] || fallback; }

function createAppServer({ publicDir, envCookie = '', vendorDir = null } = {}) {
  const rootDir = path.resolve(publicDir);

  function json(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  function serveStatic(res, pathname) {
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

  // 上游 body 转发。客户端断开（切歌、拖动进度）时立刻取消上游，
  // 否则 reader 和等待 drain 的 Promise 会一直挂着，直到进程回收。
  async function pipeBody(req, res, body) {
    const reader = body.getReader();
    let aborted = false;
    let release = null;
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
        if (!res.write(value)) {
          await new Promise((resolve) => {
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

  // Cookie 只从请求头读，不出现在 URL、日志或浏览器历史里。
  function cookieOf(req) {
    return (req.headers['x-bili-cookie'] || envCookie || '').trim();
  }

  function hostAllowed(hostname, list) {
    const host = hostname.toLowerCase();
    return list.some((s) => host === s || host.endsWith(`.${s}`));
  }

  // 探一个候选视频：真合集 → 歌单；没合集但够长 → 拼盘；都不是 → null。
  // 两种情况都只用一次 view 请求，拼盘路径不额外打接口。
  async function probePlaylistCandidate(item, cookie) {
    let info;
    try {
      info = await bili.getVideoInfo(item.bvid, cookie);
    } catch {
      return null;
    }
    const season = info?.ugc_season;
    if (season && season.ep_count && season.ep_count >= 4) {
      return {
        kind: 'season',
        bvid: item.bvid,
        title: String(season.title || item.title).trim(),
        cover: bili.coverOf(season.cover, item.pic),
        author: item.author,
        epCount: season.ep_count,
        intro: String(season.intro || '').slice(0, 80),
      };
    }
    if (bili.isCompilation(info, { requireTitle: true })) {
      return {
        kind: 'compilation',
        bvid: item.bvid,
        title: String(info.title || item.title).trim(),
        cover: bili.normalizePic(info.pic) || item.pic,
        author: info.owner?.name || item.author || '',
        epCount: Array.isArray(info.pages) && info.pages.length > 1 ? info.pages.length : 1,
        duration: info.duration || 0,
        intro: String(info.desc || '').slice(0, 80),
      };
    }
    return null;
  }

  function splitProbeResults(probed) {
    const seen = new Set();
    const seasons = [];
    const compilations = [];
    for (const p of probed) {
      if (!p || seen.has(p.title)) continue;
      seen.add(p.title);
      (p.kind === 'compilation' ? compilations : seasons).push(p);
    }
    return { items: seasons, compilations };
  }

  // ---------- 内容发现 ----------

  async function apiFeed(req, res, u) {
    const categoryId = u.searchParams.get('category') || 'huayu';
    const page = Math.max(1, Math.min(Number(u.searchParams.get('page') || 1), 50));
    const pageSize = Math.max(6, Math.min(Number(u.searchParams.get('pageSize') || 24), 40));
    const cookie = cookieOf(req);

    const category = categories.getCategory(categoryId);
    if (!category) return json(res, 400, { error: '未知分类' });

    const key = `feed:${categoryId}:${page}:${pageSize}:${bili.cookieTag(cookie)}`;
    const degradedKey = `${key}:degraded`;
    if (u.searchParams.get('refresh') === '1') {
      cache.drop(key);
      cache.drop(degradedKey);
    }

    // 正常结果缓存 10 分钟。降级结果单独放一个 key、只留 30 秒：
    // 风控一恢复，下一次刷新就能拿回搜索源，不会被 10 分钟缓存锁死。
    const cached = cache.get(key);
    if (cached) return json(res, 200, cached);
    const degraded = cache.get(degradedKey);
    if (degraded) return json(res, 200, degraded);

    let payload;
    try {
      // 主路径：搜索按关键词翻页，内容近乎无限。
      const result = await bili.searchVideos({
        keyword: category.keyword, page, pageSize, cookie,
      });
      payload = {
        items: result.items,
        page,
        hasMore: page < Math.min(result.numPages || 1, 50),
        total: result.numResults,
        source: 'search',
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
          degradedReason: err.message,
        };
      }
    }

    if (payload.source === 'search') cache.set(key, payload, 10 * 60 * 1000);
    else if (payload.source === 'region') cache.set(degradedKey, payload, 30 * 1000);
    return json(res, 200, payload);
  }

  // 推荐歌单：搜索「合集」类关键词，逐个探合集字段。
  // 搜索结果里的 episode_count_text 不可靠（实测 0/20），只能探 view 接口。
  async function apiPlaylists(req, res, u) {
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
      const pool = (looksLikeAlbum.length >= 4 ? looksLikeAlbum : candidates).slice(0, 12);
      const probed = await mapLimit(pool, 4, (item) => probePlaylistCandidate(item, cookie));
      const { items, compilations } = splitProbeResults(probed);
      // 推荐位以真合集为主，拼盘最多补 2 个，排在合集之后，不混排。
      return { items: items.slice(0, limit), compilations: compilations.slice(0, 2) };
    });
    return json(res, 200, items);
  }

  async function apiSearch(req, res, u) {
    const keyword = (u.searchParams.get('keyword') || '').trim();
    if (!keyword) return json(res, 400, { error: '缺少搜索关键词' });
    const page = Math.max(1, Math.min(Number(u.searchParams.get('page') || 1), 50));
    const type = u.searchParams.get('type') === 'playlist' ? 'playlist' : 'video';
    const ORDER_VALUES = ['totalrank', 'pubdate', 'click', 'stow', 'dm'];
    const order = ORDER_VALUES.includes(u.searchParams.get('order')) ? u.searchParams.get('order') : 'totalrank';
    const cookie = cookieOf(req);

    if (type === 'playlist') {
      const key = `searchpl:${keyword}:${page}:${bili.cookieTag(cookie)}`;
      const items = await cache.wrap(key, 10 * 60 * 1000, async () => {
        const { items: candidates } = await bili.searchVideos({
          keyword: `${keyword} 合集 歌单`, page, pageSize: 20, cookie,
        });
        const pool = candidates.slice(0, 14);
        const probed = await mapLimit(pool, 4, (item) => probePlaylistCandidate(item, cookie));
        return splitProbeResults(probed);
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

  async function apiSeason(req, res, u) {
    const bvid = u.searchParams.get('bvid');
    if (!bvid) return json(res, 400, { error: '缺少 bvid 参数' });
    if (!BVID_RE.test(bvid)) return json(res, 400, BAD_BVID);
    const season = await bili.getSeason(bvid, cookieOf(req));
    if (!season) return json(res, 404, { error: '这个视频不是合集，时长也不够作为拼盘', code: 'NO_SEASON', kind: 'skip' });
    return json(res, 200, season);
  }

  // ---------- 播放 ----------

  async function apiTrack(req, res, u) {
    const bvid = u.searchParams.get('bvid');
    if (!bvid) return json(res, 400, { error: '缺少 bvid 参数' });
    if (!BVID_RE.test(bvid)) return json(res, 400, BAD_BVID);
    const cookie = cookieOf(req);
    const quality = u.searchParams.get('quality') || 'auto';

    let cid = u.searchParams.get('cid');
    if (cid && !CID_RE.test(cid)) return json(res, 400, BAD_CID);
    let info = null;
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
      pic: bili.normalizePic(info?.pic || ''),
      season,
    });
  }

  async function apiChapters(req, res, u) {
    const bvid = u.searchParams.get('bvid');
    const cid = u.searchParams.get('cid');
    if (!bvid || !cid) return json(res, 400, { error: '缺少 bvid 或 cid' });
    if (!BVID_RE.test(bvid)) return json(res, 400, BAD_BVID);
    if (!CID_RE.test(cid)) return json(res, 400, BAD_CID);
    const chapters = await bili.getChapters(bvid, cid, cookieOf(req));
    return json(res, 200, { chapters });
  }

  async function proxyAudio(req, res, u, isHead) {
    const entry = lookupAudio(u.searchParams.get('id'));
    if (!entry) return json(res, 404, { error: '音轨地址已失效，请重新播放', code: 'AUDIO_EXPIRED', kind: 'skip' });
    const headers = { 'User-Agent': bili.UA, 'Referer': bili.REFERER };
    if (req.headers.range) headers.Range = req.headers.range;
    if (entry.cookie) headers.Cookie = entry.cookie;

    // 主地址失败时依次换备用 CDN。
    let upstream = null;
    let lastStatus = 0;
    for (const target of entry.urls) {
      const parsed = new URL(target);
      if (!hostAllowed(parsed.hostname, AUDIO_HOSTS)) continue;
      try {
        upstream = await fetch(target, { headers, method: isHead ? 'HEAD' : 'GET' });
      } catch {
        upstream = null;
        continue;
      }
      if (upstream.status === 404 || upstream.status === 405) {
        if (upstream.body) await upstream.body.cancel();
        try { upstream = await fetch(target, { headers, method: 'GET' }); } catch { upstream = null; continue; }
      }
      if (upstream.ok || upstream.status === 206) break;
      lastStatus = upstream.status;
      if (upstream.body) await upstream.body.cancel();
      upstream = null;
    }
    if (!upstream) {
      return json(res, 502, { error: lastStatus ? `音轨服务器返回 ${lastStatus}` : '音轨服务器连接失败', code: 'UPSTREAM', kind: 'retry' });
    }
    const outHeaders = {
      'Content-Type': upstream.headers.get('content-type') || 'audio/mp4',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    for (const key of ['content-length', 'content-range', 'etag']) {
      const value = upstream.headers.get(key);
      if (value) outHeaders[key] = value;
    }
    res.writeHead(upstream.status === 206 ? 206 : 200, outHeaders);
    if (isHead || !upstream.body) return res.end();
    return await pipeBody(req, res, upstream.body);
  }

  async function proxyImage(req, res, u) {
    const imageUrl = u.searchParams.get('u');
    if (!imageUrl) return json(res, 400, { error: '缺少图片地址' });
    let parsed;
    try { parsed = new URL(imageUrl); } catch { return json(res, 400, { error: '图片地址格式错误' }); }
    if (!hostAllowed(parsed.hostname, IMAGE_HOSTS)) {
      return json(res, 403, { error: `图片域名不在白名单内：${parsed.hostname}` });
    }
    const upstream = await fetch(imageUrl, {
      headers: { 'User-Agent': bili.UA, 'Referer': bili.REFERER },
    });
    if (!upstream.ok) return json(res, 502, { error: `图片服务器返回 ${upstream.status}` });
    res.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400',
    });
    if (!upstream.body) return res.end();
    return await pipeBody(req, res, upstream.body);
  }

  // ---------- 登录 ----------

  // 登录类接口一律不读已存的 Cookie：扫码过程必须是干净会话，status 则显式指定。
  async function apiLoginStatus(req, res) {
    const cookie = login.normalizeCookie(req.headers['x-bili-cookie'] || '');
    if (!cookie) return json(res, 200, { isLogin: false });
    const user = await login.getUserInfo(cookie);
    return json(res, 200, user ? { isLogin: true, user } : { isLogin: false });
  }

  async function apiLoginPoll(req, res, u) {
    const key = (u.searchParams.get('qrcodeKey') || '').trim();
    if (!/^[0-9a-f]{32}$/i.test(key)) return json(res, 400, { error: '缺少或非法的 qrcodeKey', code: 'BAD_REQUEST', kind: 'skip' });
    return json(res, 200, await login.pollQr(key));
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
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
        case '/audio':
          return await proxyAudio(req, res, u, req.method === 'HEAD');
        case '/image':
          return await proxyImage(req, res, u);
        default:
          if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(res, u.pathname);
          return json(res, 405, { error: '不支持的请求方法' });
      }
    } catch (err) {
      const payload = errorPayload(err);
      return json(res, statusFor(payload.code), payload);
    }
  });

  return server;
}

module.exports = { createAppServer, mapLimit };
