// 听潮推荐算法 —— 全项目唯一一份实现。
//
// 对外接口（其他程序直接 require 本模块即可，不需要经过 HTTP）：
//   recommend(signals, options)      全流程：清洗信号 → 画像 → 拉候选 → 打分 → 歌单分类
//   buildProfile(signals, now?)      只要画像
//   rankCandidates(profile, cands, limit)   只要打分排序
//   probePlaylists(seeds, cookie, options?) 歌单判定与分类（搜索路径也复用它）
//   parseSignals(body)               清洗外部传入的信号
//
// 调节口味、权重、门槛、并发、缓存，只改下面「可调参数」一节；其他地方不要写死数字。
// 依赖只有两个：bili（取候选）与 cache（省请求）。不读文件、不落盘、不上传任何东西。

import crypto from 'node:crypto';
import * as bili from './bili';
import * as cache from './cache';

const BVID_RE = bili.BVID_RE;

// ===================== 可调参数（调口味只改这里） =====================

export const TUNING = {
  // —— 冷启动 ——
  /** 有效行为（播过且听进去）少于这么多条就不做个性化。 */
  coldMinEffective: 8,
  /** 「听进去」的最低秒数。低于它说明点开就走。 */
  listenFloorSec: 30,
  /** 行为权重的时间衰减天数。 */
  decayDays: 30,

  // —— 行为权重（画像） ——
  bPlay: 1.0,
  bFinish: 1.5,
  bManual: 0.8,
  bSkip: -1.2,
  bLiked: 5,
  bInAlbum: 3,
  /** 常听 UP 主取前 N 个。 */
  upTop: 8,
  /** related 种子最多取几个（一个种子一次请求）。 */
  seedMax: 5,
  /** 常听 UP 主投稿最多取前几个（需要登录）。 */
  spaceUpMax: 3,
  keywordMax: 12,

  // —— 打分权重（排序） ——
  wUp: 3.0,
  wKeyword: 2.0,
  wHeat: 1.0,
  wSeed: 0.8,
  wDuration: 0.5,
  wHeard: -2.5,
  /** 热度 = min(1, log10(播放量+1) / heatCap)。不封顶的话热门内容会把个人信号整个压掉。 */
  heatCap: 6,
  /** 标题命中的画像关键词最多算几个。 */
  keywordHitMax: 3,
  /** 同一 UP 主第 2 个及以后的候选扣多少分（多样性打散）。 */
  dupAuthorPenalty: 1.5,

  // —— 歌单判定 ——
  /** 合集/分 P 少于这么多首就不算歌单。 */
  minEpCount: 4,
  /** 单 P 长视频算「拼盘」的最低时长。 */
  playlistMinSec: 1800,
  /** 拼盘最多补几个（排在歌单之后，不混排）。 */
  compilationLimit: 2,

  // —— 候选池与缓存 ——
  /** 候选池里最多留多少首已排序的单曲。limit 只是从池子里取多少，「换一批」接着往后取。 */
  poolMax: 120,
  /** 候选池里最多探测多少个歌单。 */
  playlistPoolMax: 12,
  relatedConcurrency: 3,
  spaceConcurrency: 2,
  probeConcurrency: 4,
  resultTtlMs: 10 * 60 * 1000,
};

// 风格与场景词表，与 lib/categories.ts 的 14 个分类对齐，另加一批标题里常见的说法。
// 不做分词：中文标题里硬切词会把「周杰伦」切成「周杰」，命中率反而不如固定词表。
const GENRE_WORDS = [
  '华语', '国语', '粤语', '欧美', '英文', '日文', '日韩', '韩文', '纯音乐', '轻音乐', '摇滚', '民谣',
  '电子', '电音', '说唱', '嘻哈', '古典', '爵士', '钢琴', '吉他', '治愈', '怀旧', '老歌', '经典',
  '无损', '歌词版', '分P', '助眠', '白噪音', '学习', '专注', '健身', '运动', '通勤', '开车', '睡前',
  '现场', '翻唱', '原唱', '纯享', '连播', '合集', '歌单', '精选', '串烧', '车载', 'DJ', 'remix',
];

// 与 lib/bili.ts 的 COMPILATION_TITLE 同一套判断，这里独立一份避免为它改导出面。
const PLAYLIST_TITLE = /连播|精选|合集|歌单|合辑|串烧|小时|纯享|playlist|mix|hours?/i;

// ===================== 类型 =====================

export interface PlayStatSignal {
  bvid: string;
  mid: string;
  author: string;
  title: string;
  duration: number;
  playCount: number;
  listenSec: number;
  finishCount: number;
  skipCount: number;
  manualCount: number;
  liked: boolean;
  inAlbum: boolean;
  lastPlayedAt: number;
}

export interface SavedPlaylistSignal {
  seedBvid: string;
  author: string;
  title: string;
}

export interface TasteSignals {
  stats: PlayStatSignal[];
  disliked: string[];
  savedPlaylists: SavedPlaylistSignal[];
}

export interface UpEntry {
  mid: string;
  author: string;
  score: number;
}

export interface TasteProfile {
  cold: boolean;
  upTop: UpEntry[];
  keywords: string[];
  durationPref: number;
  seedBvids: string[];
  seedTitles: Record<string, string>;
  strongSeeds: string[];
  heard: string[];
  disliked: string[];
  fingerprint: string;
}

/** 候选：related 与 UP 主投稿统一成这个形状再打分。 */
export interface Candidate {
  bvid: string;
  title: string;
  author: string;
  mid: string;
  pic: string;
  duration: number;
  views: number;
  seasonId: number;
  source: 'related' | 'space';
  seedBvid: string;
  seedStrong: boolean;
  rcmdReason: string;
}

export interface ScoredCandidate extends Candidate {
  score: number;
  reason: string;
}

/**
 * 歌单分三类（2026-12-04 实测后定）：
 *   season       真合集（ugc_season），每集一个独立视频
 *   pages        分 P 歌单，一个视频多个分 P、每 P 一首歌（实测 UP 主的「50 首合集」全是这种）
 *   compilation  单 P 长视频拼盘，只能靠 UP 主的章节切分，切分精度差 —— 只有它该被限制数量
 */
export type PlaylistKind = 'season' | 'pages' | 'compilation';

export interface PlaylistCandidate {
  kind: PlaylistKind;
  bvid: string;
  title: string;
  cover: string;
  author: string;
  epCount: number;
  duration?: number;
  intro: string;
}

/** 探测歌单只需要这四个字段，搜索结果与推荐候选都满足。 */
export interface ProbeSeed {
  bvid: string;
  title: string;
  pic: string;
  author: string;
}

export interface PlaylistSplit {
  items: PlaylistCandidate[];
  compilations: PlaylistCandidate[];
}

export interface ProfileSummary {
  cold: boolean;
  upTop: Array<{ author: string; score: number }>;
  keywords: string[];
  durationPref: number;
}

export interface RecommendedTrack {
  bvid: string;
  title: string;
  author: string;
  pic: string;
  duration: number;
  views: number;
  reason: string;
}

export interface RecommendOptions {
  /** B 站 Cookie。**没有 SESSDATA 时「常听 UP 主」这一路自动为空**，related 那一路仍可用。 */
  cookie?: string;
  /** 单曲条数，6–40。 */
  limit?: number;
  /** 歌单条数，2–12。 */
  playlistLimit?: number;
  /** 强制绕过缓存（含 related / 投稿缓存）。右上角刷新用；「换一批」用 exclude，不丢缓存。 */
  refresh?: boolean;
  /**
   * 已经展示过的 bvid，本次结果里不再出现，用于「换一批」。
   * 只影响这一次从候选池里取哪几首，不进画像、不进缓存 key；最多 300 条。
   */
  exclude?: string[];
  /** 画像的时间基准，测试时可固定。 */
  now?: number;
}

export interface RecommendResult {
  cold: boolean;
  profile: ProfileSummary;
  tracks: RecommendedTrack[];
  playlists: PlaylistSplit;
  sources: { related: number; space: number; candidates: number };
}

// ===================== 通用工具 =====================

/** 并发上限执行器：items 顺序与结果顺序一致。 */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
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

function num(v: unknown, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, max);
}

function text(v: unknown, max: number): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// ===================== 输入清洗 =====================

// 外部传入的信号不可信：字段可能缺失、数值可能是负数或字符串、bvid 可能畸形。
// 畸形 bvid 一旦流到选择器里会抛 SyntaxError，整条渲染链路会断。
export function parseSignals(body: unknown): TasteSignals {
  const src = (body && typeof body === 'object' ? body : {}) as Record<string, any>;
  const rawStats = Array.isArray(src.stats) ? src.stats.slice(0, 400) : [];
  const stats: PlayStatSignal[] = [];
  for (const s of rawStats) {
    if (!s || !BVID_RE.test(String(s.bvid || ''))) continue;
    stats.push({
      bvid: String(s.bvid),
      mid: text(s.mid, 24).replace(/[^\d]/g, ''),
      author: text(s.author, 60),
      title: text(s.title, 160),
      duration: num(s.duration, 24 * 3600),
      playCount: Math.floor(num(s.playCount, 1e6)),
      listenSec: num(s.listenSec, 1e8),
      finishCount: Math.floor(num(s.finishCount, 1e6)),
      skipCount: Math.floor(num(s.skipCount, 1e6)),
      manualCount: Math.floor(num(s.manualCount, 1e6)),
      liked: Boolean(s.liked),
      inAlbum: Boolean(s.inAlbum),
      lastPlayedAt: num(s.lastPlayedAt, Date.now() + 86400000),
    });
  }
  const disliked = (Array.isArray(src.disliked) ? src.disliked.slice(0, 500) : [])
    .map((b: unknown) => String(b || ''))
    .filter((b: string) => BVID_RE.test(b));
  const savedPlaylists = (Array.isArray(src.savedPlaylists) ? src.savedPlaylists.slice(0, 50) : [])
    .filter((p: any) => p && BVID_RE.test(String(p.seedBvid || '')))
    .map((p: any) => ({ seedBvid: String(p.seedBvid), author: text(p.author, 60), title: text(p.title, 160) }));
  return { stats, disliked, savedPlaylists };
}

// ===================== 画像 =====================

function behaviorWeight(s: PlayStatSignal): number {
  return s.playCount * TUNING.bPlay
    + s.finishCount * TUNING.bFinish
    + s.manualCount * TUNING.bManual
    + s.skipCount * TUNING.bSkip
    + (s.liked ? TUNING.bLiked : 0)
    + (s.inAlbum ? TUNING.bInAlbum : 0);
}

function decay(lastPlayedAt: number, now: number): number {
  if (!lastPlayedAt) return 0.2;
  const days = Math.max(0, (now - lastPlayedAt) / 86400000);
  return Math.exp(-days / TUNING.decayDays);
}

export function buildProfile(signals: TasteSignals, now = Date.now()): TasteProfile {
  const stats = signals.stats;
  const effective = stats.filter((s) => s.playCount >= 1 && s.listenSec >= TUNING.listenFloorSec);
  const cold = effective.length < TUNING.coldMinEffective;

  const upMap = new Map<string, UpEntry>();
  const wordScore = new Map<string, number>();
  for (const s of stats) {
    const w = Math.max(0, behaviorWeight(s)) * decay(s.lastPlayedAt, now);
    if (w <= 0) continue;
    // mid 缺失时退回按 UP 主名字聚合：老数据（v2 迁移过来的）没有 mid。
    const key = s.mid || `name:${s.author}`;
    const cur = upMap.get(key);
    if (cur) cur.score += w;
    else upMap.set(key, { mid: s.mid, author: s.author, score: w });
    for (const word of GENRE_WORDS) {
      if (s.title.toLowerCase().includes(word.toLowerCase())) {
        wordScore.set(word, (wordScore.get(word) || 0) + w);
      }
    }
  }
  const upTop = [...upMap.values()].sort((a, b) => b.score - a.score).slice(0, TUNING.upTop);

  // UP 主名也算关键词：「典藏音乐」这类名字常出现在别人转载的标题里。
  const keywords = [...wordScore.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(1, TUNING.keywordMax - 5))
    .map(([w]) => w);
  for (const up of upTop.slice(0, 5)) {
    if (up.author && !keywords.includes(up.author)) keywords.push(up.author);
  }

  // 时长偏好：按实际收听时长加权的时长中位数。没听够就留 0，打分时跳过这一项。
  let durationPref = 0;
  if (effective.length) {
    const pairs = effective
      .filter((s) => s.duration > 0)
      .map((s) => ({ d: s.duration, w: Math.max(1, s.listenSec) }))
      .sort((a, b) => a.d - b.d);
    const total = pairs.reduce((n, p) => n + p.w, 0);
    let acc = 0;
    for (const p of pairs) {
      acc += p.w;
      if (acc >= total / 2) { durationPref = p.d; break; }
    }
  }

  // 种子：喜欢/专辑/收藏歌单优先，其次按行为权重。related 只接受 bvid，所以这里不按 UP 主演算。
  const seedPool: Array<{ bvid: string; weight: number; strong: boolean; title: string }> = [];
  for (const s of stats) {
    seedPool.push({
      bvid: s.bvid,
      weight: Math.max(0, behaviorWeight(s)) * decay(s.lastPlayedAt, now),
      strong: s.liked || s.inAlbum,
      title: s.title,
    });
  }
  for (const p of signals.savedPlaylists) {
    seedPool.push({ bvid: p.seedBvid, weight: 5, strong: true, title: p.title });
  }
  seedPool.sort((a, b) => Number(b.strong) - Number(a.strong) || b.weight - a.weight);
  const seedBvids: string[] = [];
  const seedTitles: Record<string, string> = {};
  const strongSeeds: string[] = [];
  for (const s of seedPool) {
    if (seedBvids.length >= TUNING.seedMax) break;
    if (seedBvids.includes(s.bvid) || s.weight <= 0) continue;
    seedBvids.push(s.bvid);
    seedTitles[s.bvid] = s.title;
    if (s.strong) strongSeeds.push(s.bvid);
  }

  const fingerprint = crypto
    .createHash('sha1')
    .update([...upTop.map((u) => u.mid || u.author), ...seedBvids, ...keywords].join('|'))
    .digest('hex')
    .slice(0, 8);

  return {
    cold,
    upTop,
    keywords,
    durationPref,
    seedBvids,
    seedTitles,
    strongSeeds,
    heard: stats.map((s) => s.bvid),
    disliked: signals.disliked,
    fingerprint,
  };
}

export function profileSummary(profile: TasteProfile): ProfileSummary {
  return {
    cold: profile.cold,
    upTop: profile.upTop.slice(0, 5).map((x) => ({ author: x.author, score: Math.round(x.score * 10) / 10 })),
    keywords: profile.keywords.slice(0, 8),
    durationPref: profile.durationPref,
  };
}

// ===================== 打分 =====================

function upMatchScore(profile: TasteProfile, c: Candidate): { score: number; author: string } {
  const idx = profile.upTop.findIndex((u) => (c.mid && u.mid === c.mid) || (!c.mid && u.author === c.author));
  if (idx < 0) return { score: 0, author: '' };
  // 第 1 名 1.0，末位约 0.4：常听程度递减，但不为 0。
  return { score: 1 - (idx / TUNING.upTop) * 0.6, author: profile.upTop[idx].author };
}

function keywordHits(profile: TasteProfile, c: Candidate): string[] {
  const lower = c.title.toLowerCase();
  const hits: string[] = [];
  for (const kw of profile.keywords) {
    if (kw && lower.includes(kw.toLowerCase())) hits.push(kw);
    if (hits.length >= TUNING.keywordHitMax) break;
  }
  return hits;
}

function durationFit(pref: number, duration: number): number {
  if (!pref || !duration) return 0;
  // 用对数比值：偏好 4 分钟时，2 分钟与 8 分钟的差距一样大。
  const ratio = Math.abs(Math.log(duration / pref));
  return Math.max(0, 1 - ratio / 1.5);
}

function baseScore(profile: TasteProfile, c: Candidate): number {
  const up = upMatchScore(profile, c).score;
  const kw = keywordHits(profile, c).length;
  // 热度只做同分时的决胜项，封顶 1.0。
  const heat = Math.min(1, Math.log10(Math.max(0, c.views) + 1) / TUNING.heatCap);
  const seed = c.source === 'related' && c.seedStrong ? 1 : 0;
  const fit = durationFit(profile.durationPref, c.duration);
  const heard = profile.heard.includes(c.bvid) ? 1 : 0;
  return TUNING.wUp * up
    + TUNING.wKeyword * kw
    + TUNING.wHeat * heat
    + TUNING.wSeed * seed
    + TUNING.wDuration * fit
    + TUNING.wHeard * heard;
}

function reasonFor(profile: TasteProfile, c: Candidate): string {
  const up = upMatchScore(profile, c);
  if (up.score > 0 && up.author) return `你常听 ${up.author}`;
  if (c.source === 'related' && c.seedBvid) {
    const title = profile.seedTitles[c.seedBvid];
    return title ? `和你听过的《${title.slice(0, 18)}》相似` : '和你听过的内容相似';
  }
  const kw = keywordHits(profile, c)[0];
  if (kw) return `你偏好「${kw}」`;
  if (profile.heard.includes(c.bvid)) return '你听过';
  return c.rcmdReason || '';
}

function authorKey(c: Candidate): string {
  return c.mid || `name:${c.author}`;
}

// 贪心选取：每轮取「基础分 − 同 UP 主已选数 × 惩罚」最高的一条。
// 一次性排序加惩罚压不住同质化——热门 UP 主的条目会整屏连排。
export function rankCandidates(profile: TasteProfile, candidates: Candidate[], limit: number): ScoredCandidate[] {
  const pool = candidates
    .filter((c) => !profile.disliked.includes(c.bvid))
    .map((c) => ({ c, base: baseScore(profile, c), reason: reasonFor(profile, c) }));
  const picked: ScoredCandidate[] = [];
  const counts = new Map<string, number>();
  while (picked.length < limit && pool.length) {
    let bestIdx = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < pool.length; i += 1) {
      const eff = pool[i].base - TUNING.dupAuthorPenalty * (counts.get(authorKey(pool[i].c)) || 0);
      if (eff > bestScore) { bestScore = eff; bestIdx = i; }
    }
    const [take] = pool.splice(bestIdx, 1);
    const key = authorKey(take.c);
    counts.set(key, (counts.get(key) || 0) + 1);
    picked.push({ ...take.c, score: Math.round(bestScore * 100) / 100, reason: take.reason });
  }
  return picked;
}

// ===================== 歌单判定与分类 =====================

// 歌单候选粗筛：related 里 season_id>0 的就是真合集（已用 view 交叉验证），
// UP 主投稿里的「50 首合集」多是分 P 视频，只能靠时长 + 标题粗筛。
export function looksLikePlaylist(c: Candidate): boolean {
  if (c.seasonId > 0) return true;
  return c.duration >= TUNING.playlistMinSec && PLAYLIST_TITLE.test(c.title);
}

export function pickPlaylistCandidates(profile: TasteProfile, candidates: Candidate[], limit: number): ScoredCandidate[] {
  return rankCandidates(profile, candidates.filter(looksLikePlaylist), limit);
}

// 探一个候选到底是什么。搜索结果里的 episode_count_text 不可靠（实测 0/20），只能探 view。
// 三类判定顺序：真合集 → 分 P 歌单 → 单 P 拼盘。
export async function probePlaylist(seed: ProbeSeed, cookie = ''): Promise<PlaylistCandidate | null> {
  let info: bili.VideoInfo;
  try {
    info = await bili.getVideoInfo(seed.bvid, cookie);
  } catch {
    return null;
  }
  const season = info?.ugc_season;
  if (season && season.ep_count && season.ep_count >= TUNING.minEpCount) {
    return {
      kind: 'season',
      bvid: seed.bvid,
      title: String(season.title || seed.title).trim(),
      cover: bili.coverOf(season.cover, seed.pic),
      author: seed.author,
      epCount: season.ep_count,
      intro: String(season.intro || '').slice(0, 80),
    };
  }
  const pages = Array.isArray(info?.pages) ? info.pages : [];
  if (pages.length >= TUNING.minEpCount) {
    return {
      kind: 'pages',
      bvid: seed.bvid,
      title: String(info.title || seed.title).trim(),
      cover: bili.normalizePic(info.pic) || seed.pic,
      author: info.owner?.name || seed.author || '',
      epCount: pages.length,
      duration: info.duration || 0,
      intro: String(info.desc || '').slice(0, 80),
    };
  }
  if (bili.isCompilation(info, { requireTitle: true })) {
    return {
      kind: 'compilation',
      bvid: seed.bvid,
      title: String(info.title || seed.title).trim(),
      cover: bili.normalizePic(info.pic) || seed.pic,
      author: info.owner?.name || seed.author || '',
      epCount: 1,
      duration: info.duration || 0,
      intro: String(info.desc || '').slice(0, 80),
    };
  }
  return null;
}

/** 歌单在前、拼盘在后，两类不混排；按标题去重。 */
export function splitPlaylists(probed: Array<PlaylistCandidate | null>): PlaylistSplit {
  const seen = new Set<string>();
  const items: PlaylistCandidate[] = [];
  const compilations: PlaylistCandidate[] = [];
  for (const p of probed) {
    if (!p || seen.has(p.title)) continue;
    seen.add(p.title);
    (p.kind === 'compilation' ? compilations : items).push(p);
  }
  return { items, compilations };
}

/**
 * 批量探测并分类。搜索路径与推荐路径共用，保证「什么算歌单」只有一套判断。
 * limit 缺省不截断；compilationLimit 缺省用 TUNING（推荐位只补 2 个拼盘）。
 */
export async function probePlaylists(
  seeds: ProbeSeed[],
  cookie = '',
  options: { limit?: number; compilationLimit?: number } = {},
): Promise<PlaylistSplit> {
  const probed = await mapLimit(seeds, TUNING.probeConcurrency, (s) => probePlaylist(s, cookie));
  const { items, compilations } = splitPlaylists(probed);
  const { limit = items.length, compilationLimit = TUNING.compilationLimit } = options;
  return { items: items.slice(0, limit), compilations: compilations.slice(0, compilationLimit) };
}

// ===================== 全流程 =====================

function relatedToCandidate(item: bili.RelatedItem, seedBvid: string, seedStrong: boolean): Candidate {
  return {
    bvid: item.bvid,
    title: item.title,
    author: item.author,
    mid: item.mid,
    pic: item.pic,
    duration: item.duration,
    views: item.views,
    seasonId: item.seasonId,
    source: 'related',
    seedBvid,
    seedStrong,
    rcmdReason: item.rcmdReason,
  };
}

function spaceToCandidate(item: bili.SpaceVideo): Candidate {
  return {
    bvid: item.bvid,
    title: item.title,
    author: item.author,
    mid: item.mid,
    pic: item.pic,
    duration: item.duration,
    views: item.views,
    seasonId: item.seasonId,
    source: 'space',
    seedBvid: '',
    seedStrong: false,
    rcmdReason: '',
  };
}

/** 「换一批」要把候选缓存一起丢掉：related 自带随机性但自己也缓存 10 分钟。 */
function dropCandidateCaches(profile: TasteProfile, cookie: string): void {
  for (const bvid of profile.seedBvids) cache.drop(bili.relatedCacheKey(bvid, cookie));
  for (const up of profile.upTop.slice(0, TUNING.spaceUpMax)) {
    if (up.mid) cache.drop(bili.spaceCacheKey(up.mid, cookie));
  }
}

/**
 * 推荐主入口。其他程序只要准备好信号就能直接调用：
 *
 *   const { recommend } = require('./dist/lib/taste.js');
 *   const result = await recommend(signals, { cookie, limit: 24, playlistLimit: 8 });
 *   result.tracks      // 已按口味排好序的单曲，每条带 reason
 *   result.playlists   // { items: 真合集 + 分P歌单, compilations: 单P拼盘 }
 *   result.cold        // true 表示行为数据不够，调用方应回落常规列表
 */
export async function recommend(signals: unknown, options: RecommendOptions = {}): Promise<RecommendResult> {
  const { cookie = '', limit = 24, playlistLimit = 8, refresh = false, now } = options;
  const trackLimit = Math.max(6, Math.min(Math.floor(num(limit, 40)) || 24, 40));
  const plLimit = Math.max(2, Math.min(Math.floor(num(playlistLimit, 12)) || 8, 12));
  const exclude = new Set(
    (Array.isArray(options.exclude) ? options.exclude.slice(0, 300) : [])
      .map((b) => String(b || ''))
      .filter((b: string) => BVID_RE.test(b)),
  );

  const profile = buildProfile(parseSignals(signals), now);
  const summary = profileSummary(profile);
  const empty: RecommendResult = {
    cold: profile.cold,
    profile: summary,
    tracks: [],
    playlists: { items: [], compilations: [] },
    sources: { related: 0, space: 0, candidates: 0 },
  };
  if (profile.cold) return empty;

  // 缓存的是「候选池」而不是某一次的结果：池子按画像指纹存一份，
  // limit 与 exclude 都不进 key，换一批、改条数、点不感兴趣都不必重新打上游。
  const poolKey = `foryou-pool:${profile.fingerprint}:${bili.cookieTag(cookie)}`;
  const loadPool = (force: boolean) => {
    if (force) {
      cache.drop(poolKey);
      dropCandidateCaches(profile, cookie);
    }
    return cache.wrap(poolKey, TUNING.resultTtlMs, async () => {
      const strong = new Set(profile.strongSeeds);
      const relatedLists = await mapLimit(profile.seedBvids, TUNING.relatedConcurrency, (bvid) =>
        bili.getRelated(bvid, cookie)
          .then((list) => list.map((it) => relatedToCandidate(it, bvid, strong.has(bvid))))
          .catch(() => [] as Candidate[]));
      const spaceLists = await mapLimit(
        profile.upTop.slice(0, TUNING.spaceUpMax).filter((x) => x.mid),
        TUNING.spaceConcurrency,
        (up) => bili.getSpaceVideos(up.mid, cookie)
          .then((list) => list.map(spaceToCandidate))
          .catch(() => [] as Candidate[]),
      );

      const seen = new Set<string>();
      const candidates: Candidate[] = [];
      for (const list of [...relatedLists, ...spaceLists]) {
        for (const c of list) {
          if (seen.has(c.bvid)) continue;
          seen.add(c.bvid);
          candidates.push(c);
        }
      }

      // 歌单候选先按分数收窄再探 view：探测量比「候选全探」少，且候选本身来自 related / 常听 UP 主。
      const playlistSeeds = pickPlaylistCandidates(profile, candidates, TUNING.playlistPoolMax);
      return {
        tracks: rankCandidates(profile, candidates, TUNING.poolMax),
        playlists: await probePlaylists(playlistSeeds, cookie, { limit: TUNING.playlistPoolMax }),
        sources: {
          related: relatedLists.reduce((n, l) => n + l.length, 0),
          space: spaceLists.reduce((n, l) => n + l.length, 0),
          candidates: candidates.length,
        },
      };
    });
  };

  // 不感兴趣在池子生成之后才发生时，池子里还留着它：每次取用都再过滤一遍，不必为此丢缓存。
  const hidden = new Set<string>([...profile.disliked, ...exclude]);
  const visible = <T extends { bvid: string }>(list: T[]) => list.filter((x) => !hidden.has(x.bvid));

  let pool = await loadPool(refresh);
  let tracks = visible(pool.tracks).slice(0, trackLimit);
  // 换了几批把池子掏空：丢掉池子和候选缓存再取一次。related 自带随机性，通常能拿到新的一批。
  if (!tracks.length && hidden.size && !refresh) {
    pool = await loadPool(true);
    tracks = visible(pool.tracks).slice(0, trackLimit);
  }

  return {
    cold: false,
    profile: summary,
    tracks: tracks.map((t) => ({
      bvid: t.bvid,
      title: t.title,
      author: t.author,
      pic: t.pic,
      duration: t.duration,
      views: t.views,
      reason: t.reason,
    })),
    playlists: {
      items: visible(pool.playlists.items).slice(0, plLimit),
      compilations: visible(pool.playlists.compilations).slice(0, TUNING.compilationLimit),
    },
    sources: pool.sources,
  };
}
