'use strict';

/**
 * @param {string} id
 * @returns {any}
 */
const $ = (id) => document.getElementById(id);
const audio = new Audio();
audio.preload = 'none';

// Electron 下由 preload 注入 window.tingchao；网页版没有这个对象。
const bridge = window.tingchao || null;
const isElectron = Boolean(bridge && bridge.isElectron);
if (isElectron) document.body.classList.add('electron');

// ---------- 工具 ----------

function qs(params) { return new URLSearchParams(params).toString(); }

function imgUrl(url) {
  if (!url) return '';
  if (/^(data:|blob:|\/)/.test(url)) return url;
  return `/image?${qs({ u: String(url).replace(/^http:/, 'https:') })}`;
}

// Cookie 只走请求头，不进 URL。
/** @returns {Record<string, string>} */
function apiHeaders() {
  const c = Store.getSetting('cookie');
  return c ? { 'X-Bili-Cookie': c } : {};
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = String(m).padStart(2, '0');
  return h ? `${h}:${mm}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function fmtDuration(sec) {
  if (!sec) return '';
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h} 小时 ${r} 分` : `${h} 小时`;
}

function fmtViews(n) {
  if (!n) return '';
  if (n >= 1e8) return `${(n / 1e8).toFixed(1)}亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
  return String(n);
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

// 图片加载失败统一隐藏。用捕获阶段监听，HTML 里就不用写内联 onerror，CSP 才能禁掉内联脚本。
document.addEventListener('error', (/** @type {any} */ e) => {
  if (e.target && e.target.tagName === 'IMG') e.target.style.visibility = 'hidden';
}, true);

function icon(name, cls = '') {
  return `<svg class="ic ${cls}"><use href="#i-${name}"/></svg>`;
}

let toastTimer = null;
function toast(msg, error = false, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  el.classList.toggle('error', error);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

// 带按钮的 toast：断点续播的「从头听」需要一个可点的操作，普通 toast 只有文字。
/** @param {string} msg @param {string} label @param {() => void} onAction @param {number} [ms] */
function toastAction(msg, label, onAction, ms = 4200) {
  const el = $('toast');
  el.textContent = msg;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'toast-action';
  btn.textContent = label;
  btn.addEventListener('click', () => { el.classList.add('hidden'); onAction(); });
  el.appendChild(btn);
  el.classList.remove('hidden');
  el.classList.remove('error');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

async function unwrap(res) {
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const err = /** @type {any} */ (new Error((data && data.error) || `请求失败（${res.status}）`));
    err.code = data && data.code;
    // skip：这条内容确定不能播；retry：临时问题，等会再试
    err.kind = (data && data.kind) || 'retry';
    throw err;
  }
  return data;
}

async function api(path, params = {}, signal) {
  const res = await fetch(`${path}?${qs(params)}`, { headers: apiHeaders(), ...(signal ? { signal } : {}) });
  return unwrap(res);
}

// 个性化推荐要把本机播放统计带过去，只能走 POST：信号可能有几十 KB，塞不进 URL。
// 不接中止信号：它同时服务单曲列表与推荐歌单，被任一方中止都会连累另一方。
async function apiPost(path, params = {}, body = {}) {
  const res = await fetch(`${path}?${qs(params)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...apiHeaders() },
    body: JSON.stringify(body),
  });
  return unwrap(res);
}

// 可中止的请求组：同一组里新请求会中止上一个。
// 切分类、改关键词时在途请求继续跑只会白花带宽与上游配额——靠 gen/seq 丢弃结果还不够，
// 得真的把请求停掉。登录轮询与 /api/track、/api/chapters 不走这里：前者不能被误杀，
// 后两者请求短且已有 playSeq / seq 保护。
const abortGroups = new Map();

function nextSignal(group) {
  const prev = abortGroups.get(group);
  if (prev) prev.abort();
  const ac = new AbortController();
  abortGroups.set(group, ac);
  return ac.signal;
}

// 被主动中止的请求不是失败，不能弹提示也不能显示错误态。
function isAbort(err) {
  return Boolean(err) && err.name === 'AbortError';
}

// 列表上限。无限滚动会一直累积数据与 DOM 节点，翻几十页后内存和滚动都会变差。
const LIST_LIMIT = 500;

// ---------- 状态 ----------

const FALLBACK_CATEGORIES = [
  { id: 'huayu', name: '华语流行', group: 'genre' },
  { id: 'western', name: '欧美热歌', group: 'genre' },
  { id: 'jpop', name: '日韩音乐', group: 'genre' },
  { id: 'instrumental', name: '纯音乐', group: 'genre' },
  { id: 'rock', name: '摇滚', group: 'genre' },
  { id: 'electronic', name: '电子', group: 'genre' },
  { id: 'folk', name: '民谣', group: 'genre' },
  { id: 'rap', name: '说唱', group: 'genre' },
  { id: 'classical', name: '古典', group: 'genre' },
  { id: 'jazz', name: '爵士', group: 'genre' },
  { id: 'focus', name: '学习专注', group: 'scene' },
  { id: 'sleep', name: '睡眠助眠', group: 'scene' },
  { id: 'workout', name: '运动健身', group: 'scene' },
  { id: 'commute', name: '通勤路上', group: 'scene' },
];

/** @type {PlayerState} */
const state = {
  view: 'discover',
  prevView: 'discover',
  category: 'huayu',
  categories: FALLBACK_CATEGORIES,
  feed: { items: [], rendered: 0, page: 0, hasMore: true, loading: false, source: '', category: '', order: 'foryou', personalized: false, personalizedBvids: [], seen: [], shuffling: false },
  playlists: { items: [], compilations: [], loading: false, category: '' },
  search: { keyword: '', type: 'video', order: 'totalrank', items: [], rendered: 0, page: 0, hasMore: false, loading: false, seq: 0, cooldown: 0 },
  playlist: null,
  playlistCache: new Map(),
  albumId: 'default',
  queue: [],
  queueContext: null,
  queueTrimmed: false,
  shuffle: Boolean(Store.getSetting('shuffle')),
  queueSource: [],
  index: -1,
  current: null,
  chapters: [],
  loop: Store.getSetting('loop') || 'list',
  audioRetried: false,
  pendingSeek: null,
  skipCount: 0,
};

let playSeq = 0;

const ALL_SECTIONS = ['viewDiscover', 'viewSearch', 'viewPlaylist', 'viewList'];
const SECTION = {
  discover: 'viewDiscover', search: 'viewSearch', playlist: 'viewPlaylist',
  liked: 'viewList', history: 'viewList', album: 'viewList',
};

// ---------- 视图切换 ----------

function breadcrumb(text) {
  $('breadcrumb').textContent = text;
  $('breadcrumb').title = text;
}

function showView(name) {
  if (!SECTION[name]) name = 'discover';
  if (name !== state.view && (name === 'playlist' || name === 'search')) state.prevView = state.view;
  const section = SECTION[name];
  ALL_SECTIONS.forEach((id) => $(id).classList.toggle('hidden', id !== section));
  state.view = name;
  document.querySelectorAll('.nav-item').forEach((/** @type {any} */ b) => b.classList.toggle('active', b.dataset.view === name));
  $('backBtn').classList.toggle('hidden', !(name === 'playlist' || name === 'search'));
  renderSubNav();
  if (['liked', 'history', 'album'].includes(name)) { renderList(); breadcrumb($('listTitle').textContent); }
  if (name === 'discover') { breadcrumb(`发现 · ${currentCategory().name}`); ensureFilled(); }
  if (name === 'search') breadcrumb('搜索');
  if (name === 'playlist') breadcrumb(state.playlist?.title || '歌单');
  $('content').scrollTop = 0;
}

function renderSubNav() {
  const pn = $('playlistNav');
  pn.dataset.empty = '在歌单页点「收藏歌单」';
  pn.innerHTML = Store.getSavedPlaylists().map((p) => {
    const active = state.view === 'playlist' && state.playlist && String(state.playlist.seasonId) === String(p.id);
    return `<button class="sub-item${active ? ' active' : ''}" data-pl="${escapeHtml(p.seedBvid)}" title="${escapeHtml(p.title)}">
      ${icon('disc')}<span>${escapeHtml(p.title)}</span><span class="nav-count">${p.epCount}</span></button>`;
  }).join('');

  const an = $('albumNav');
  an.dataset.empty = '点右侧加号新建';
  an.innerHTML = Store.getAlbums().map((a) => {
    const active = state.view === 'album' && state.albumId === a.id;
    return `<button class="sub-item${active ? ' active' : ''}" data-album="${escapeHtml(a.id)}">
      ${icon('list')}<span>${escapeHtml(a.name)}</span><span class="nav-count">${a.tracks.length}</span></button>`;
  }).join('');

  $('likedCount').textContent = String(Store.getLiked().length);
  $('historyCount').textContent = String(Store.getHistory().length);
}

// ---------- 渲染片段 ----------

function trackCard(t, i, opts) {
  const liked = Store.isLiked(t.bvid);
  const img = t.pic ? `<img src="${escapeHtml(imgUrl(t.pic))}" alt="" loading="lazy">` : '';
  const views = fmtViews(t.views);
  const timeLabel = t.playedAt
    ? new Date(t.playedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '';
  // 移除按钮只在专辑视图出现：加进专辑的曲目此前没有任何办法删掉。
  const removeBtn = opts && opts.removable
    ? `<button class="card-remove" data-remove="${escapeHtml(t.bvid)}" title="从专辑移除">${icon('x')}</button>`
    : '';
  // 「不感兴趣」只出现在个性化推荐的卡片上：分类搜索结果不按口味排，点了也没有可减的东西。
  const dislikeBtn = opts && opts.dislikable
    ? `<button class="card-dislike" data-dislike="${escapeHtml(t.bvid)}" title="以后少推荐这类内容">不感兴趣</button>`
    : '';
  return `<div class="card" data-bvid="${escapeHtml(t.bvid)}" data-index="${i}">
    <div class="card-cover">${img}
      <span class="card-dur">${fmtTime(t.duration)}</span>
      <span class="card-play">${icon('play')}</span>
    </div>
    <div class="card-body">
      <div class="card-title">${escapeHtml(t.title)}</div>
      <div class="card-author">${escapeHtml(t.author || 'UP 主')}</div>
      ${t.reason ? `<div class="card-reason" title="${escapeHtml(t.reason)}">${escapeHtml(t.reason)}</div>` : ''}
      <div class="card-meta">
        <button class="card-like${liked ? ' on' : ''}" data-like="${escapeHtml(t.bvid)}" title="喜欢">${icon('heart')}</button>
        ${removeBtn}${dislikeBtn}
        <span class="card-views">${timeLabel || (views ? `${views} 播放` : '')}</span>
      </div>
    </div>
  </div>`;
}

function playlistCard(pl) {
  const img = pl.cover ? `<img src="${escapeHtml(imgUrl(pl.cover))}" alt="" loading="lazy">` : '';
  const isComp = pl.kind === 'compilation';
  const isPages = pl.kind === 'pages';
  const kind = isComp ? '<span class="pl-kind compilation">拼盘</span>' : '';
  // 真合集叫「集」，分 P 歌单叫「首」，拼盘叫「段」——三者单位不同，别混。
  const meta = isComp
    ? `${pl.epCount > 1 ? `<b>${pl.epCount}</b> 段 · ` : ''}${fmtDuration(pl.duration)}`
    : `<b>${pl.epCount}</b> ${isPages ? '首' : '集'} · ${escapeHtml(pl.author || '')}`;
  return `<button class="pl-card${isComp ? ' compilation' : ''}" data-bvid="${escapeHtml(pl.bvid)}" data-kind="${escapeHtml(pl.kind || 'season')}" title="${escapeHtml(pl.title)}">
    <div class="pl-cover">${img}${icon('play')}${isComp && pl.duration ? `<span class="card-dur">${fmtDuration(pl.duration)}</span>` : ''}</div>
    <div class="pl-body">
      <div class="pl-title">${kind}${escapeHtml(pl.title)}</div>
      <div class="pl-meta">${meta}</div>
    </div>
  </button>`;
}

// 合集在前、拼盘在后，两类不混排。网格里中间放一行分隔标记；横排里靠拼盘卡自己的橙色标签区分。
function playlistCards({ items = [], compilations = [] } = {}, { divider = false } = {}) {
  const seasons = items.map(playlistCard).join('');
  if (!compilations.length) return seasons;
  const split = divider && seasons ? '<div class="pl-divider">以下为长视频拼盘 · 整段播放</div>' : '';
  return `${seasons}${split}${compilations.map(playlistCard).join('')}`;
}

function trackRow(ep, i) {
  const img = ep.pic ? `<img src="${escapeHtml(imgUrl(ep.pic))}" alt="" loading="lazy">` : '';
  return `<div class="track-row" data-bvid="${escapeHtml(ep.bvid)}" data-index="${i}">
    <div class="track-num"><span>${String(i + 1).padStart(2, '0')}</span>${icon('play')}</div>
    <div class="track-thumb">${img}</div>
    <div class="track-title" title="${escapeHtml(ep.title)}">${escapeHtml(ep.title)}</div>
    <div class="track-author">${escapeHtml(ep.author || '')}</div>
    <div class="track-dur">${fmtTime(ep.duration)}</div>
  </div>`;
}

function renderSkeleton(el, n) {
  el.innerHTML = Array.from({ length: n }, () => `<div class="skel"><div class="skel-cover"></div><div class="skel-line w60"></div><div class="skel-line w40"></div><div class="skel-gap"></div></div>`).join('');
}

function renderEmpty(el, title, sub = '') {
  el.innerHTML = `<div class="empty-state full-row">${icon('music')}<div>${escapeHtml(title)}</div><div class="empty-sub">${escapeHtml(sub)}</div></div>`;
}

function updatePlayingCard() {
  const bvid = state.current?.bvid || '';
  document.querySelectorAll('.card.playing, .track-row.playing').forEach((el) => el.classList.remove('playing'));
  if (!bvid) return;
  // 选择器侧必须转义：数据入口已过滤畸形 bvid，但内存里的 feed/queue 未必都经过那一层，
  // 抛 SyntaxError 会中断整条渲染链路。
  const sel = CSS.escape(String(bvid || ''));
  document.querySelectorAll(`.card[data-bvid="${sel}"], .track-row[data-bvid="${sel}"]`).forEach((el) => el.classList.add('playing'));
}

// ---------- 发现：分类 + 信息流 ----------

function currentCategory() {
  return state.categories.find((c) => c.id === state.category) || { id: state.category, name: state.category };
}

async function initCategories() {
  try {
    const data = await api('/api/categories');
    if (Array.isArray(data.items) && data.items.length) state.categories = data.items;
  } catch { /* 用内置分类兜底 */ }
  renderChips();
}

function renderChips() {
  const groups = { genre: $('chipsGenre'), scene: $('chipsScene') };
  for (const [group, el] of Object.entries(groups)) {
    el.innerHTML = state.categories
      .filter((c) => c.group === group)
      .map((c) => `<button class="chip${c.id === state.category ? ' active' : ''}" data-cat="${escapeHtml(c.id)}" title="${escapeHtml(c.hint || '')}">${escapeHtml(c.name)}</button>`)
      .join('');
  }
}

function resetFeed() {
  const f = state.feed;
  // gen 用来作废在途请求：哨兵元素可能在重置前就触发了一次加载，结果回来后不能污染新状态。
  f.gen = (f.gen || 0) + 1;
  f.order = Store.getSetting('feedOrder') || 'foryou';
  f.items = []; f.rendered = 0; f.page = 0; f.hasMore = true; f.loading = false; f.failed = false; f.source = ''; f.category = state.category;
  // personalized 与 source 分开记：注入个性化候选后续页仍是搜索结果，source 会被覆盖成 search，
  // 但「这一页头部是个性化」的事实不能丢。
  f.personalized = false;
  f.personalizedBvids = []; f.seen = []; f.shuffling = false;
  $('foryouShuffle').classList.add('hidden');
  $('feedTitle').textContent = currentCategory().name;
  $('degradedBanner').classList.add('hidden');
  $('tasteBanner').classList.add('hidden');
  $('feedStatus').textContent = '';
  $('feedStatus').onclick = null; $('feedStatus').classList.remove('retry');
  renderSkeleton($('trackGrid'), 12);
}

// 「猜你喜欢」一次请求同时给单曲列表和推荐歌单用，两个区块各打一次上游是白花配额。
// 60 秒内的重复调用直接复用；刷新按钮显式作废，服务端会连 related 缓存一起丢。
/** @type {{ data: any, at: number, pending: Promise<any> | null }} */
const forYou = { data: null, at: 0, pending: null };
const FOR_YOU_TTL = 60 * 1000;

async function fetchForYou({ refresh = false } = {}) {
  if (refresh) { forYou.data = null; forYou.pending = null; }
  if (forYou.data && Date.now() - forYou.at < FOR_YOU_TTL) return forYou.data;
  if (forYou.pending) return forYou.pending;
  forYou.pending = apiPost('/api/for-you', { limit: 24, playlistLimit: 8, ...(refresh ? { refresh: 1 } : {}) }, Store.signals())
    .then((data) => {
      // 冷启动结果不缓存：听够几首之后，下一次切分类就得能切到个性化，不能被 60 秒缓存卡住。
      if (data && !data.cold) { forYou.data = data; forYou.at = Date.now(); }
      return data;
    })
    .finally(() => { forYou.pending = null; });
  return forYou.pending;
}

// 冷启动说明：行为数据不够时不做半吊子个性化，直接告诉用户为什么现在还是综合排序。
function setTasteBanner(show) {
  $('tasteBanner').classList.toggle('hidden', !show);
}

async function selectCategory(id, { force = false, refresh = false } = {}) {
  if (!state.categories.some((c) => c.id === id)) return;
  if (!force && state.category === id && state.feed.category === id) { showView('discover'); return; }
  state.category = id;
  renderChips();
  showView('discover');
  resetFeed();
  await loadFeed(true, { refresh });
  if (state.category === id) loadPlaylists({ refresh });
}

async function loadFeed(first = false, { refresh = false } = {}) {
  const f = state.feed;
  if (f.loading || !f.hasMore || (!first && f.failed)) return;
  if (f.items.length >= LIST_LIMIT) { f.hasMore = false; return; }
  f.loading = true;
  const gen = f.gen;
  $('refreshBtn').classList.add('spinning');
  if (!first) $('feedStatus').textContent = '加载中...';
  const cat = state.category;
  try {
    // 「猜你喜欢」只在第一页注入个性化候选，其余位置仍由分类搜索翻页填充：
    // 搜索前排跟个人喜好相关性弱，重排它收益有限，把候选放到头部才是主要收益。
    let data = null;
    let personalized = false;
    if (f.order === 'foryou' && f.page === 0 && f.items.length === 0) {
      try {
        const tasteData = await fetchForYou({ refresh });
        if (gen !== f.gen || cat !== state.category) return;
        const tracks = (tasteData && tasteData.tracks) || [];
        if (tasteData && !tasteData.cold && tracks.length) {
          data = { items: tracks, hasMore: true, source: 'foryou' };
          personalized = true;
        } else {
          setTasteBanner(true);
        }
      } catch { /* 推荐层失败不算加载失败，回落分类搜索 */ }
    }
    if (!data) {
      data = await api('/api/feed', {
        category: cat,
        page: f.page + 1,
        pageSize: 24,
        order: f.order === 'foryou' ? 'totalrank' : f.order,
        ...(refresh ? { refresh: 1 } : {}),
      }, nextSignal('feed'));
    }
    if (gen !== f.gen || cat !== state.category) return;
    const fresh = (data.items || []).filter((t) => t && t.bvid && !f.items.some((x) => x.bvid === t.bvid));
    const room = Math.max(0, LIST_LIMIT - f.items.length);
    const accepted = fresh.slice(0, room);
    f.items.push(...accepted);
    // 个性化候选不占搜索页码：注入 24 条后，下一次续页仍从搜索第 1 页开始。
    if (!personalized) f.page = data.page || f.page + 1;
    if (personalized) {
      f.personalized = true;
      // 记下这一批是哪几首：换一批时整批换掉；seen 累计所有展示过的，交给服务端排除。
      const ids = accepted.map((t) => t.bvid);
      for (const t of accepted) t.personalized = true;
      f.personalizedBvids = ids;
      f.seen = [...(f.seen || []), ...ids].slice(-600);
    }
    f.hasMore = personalized ? true : Boolean(data.hasMore) && accepted.length > 0 && f.items.length < LIST_LIMIT;
    syncForYouShuffle();
    f.source = data.source || '';
    const degraded = f.source === 'region';
    $('degradedBanner').classList.toggle('hidden', !degraded);
    if (degraded) $('degradedBanner').textContent = '搜索接口暂时受限，当前显示分区最新内容，最多 3 页。点右上角刷新可重新尝试搜索。';
    if (feedQueueIsCurrent()) state.queue.push(...accepted);
    renderFeed();
    $('feedStatus').onclick = null;
    $('feedStatus').classList.remove('retry');
    $('feedStatus').textContent = f.hasMore
      ? ''
      : (f.items.length >= LIST_LIMIT
        ? `已加载 ${LIST_LIMIT} 条，换分类可继续`
        : (f.items.length ? '已经到底了' : ''));
    ensureFilled();
  } catch (err) {
    if (isAbort(err)) return;
    if (gen !== f.gen || cat !== state.category) return;
    toast('加载失败：' + err.message, true);
    if (first) {
      f.hasMore = false;
      renderEmpty($('trackGrid'), '内容加载失败', err.message);
      $('feedStatus').textContent = '点击重试';
      $('feedStatus').classList.add('retry');
      $('feedStatus').onclick = () => selectCategory(cat, { force: true });
    } else {
      // 续页失败不判定到底，交给用户手动重试，避免哨兵元素反复打接口触发风控。
      f.failed = true;
      $('feedStatus').textContent = '加载失败，点击重试';
      $('feedStatus').classList.add('retry');
      $('feedStatus').onclick = () => { f.failed = false; loadFeed(false); };
    }
  } finally {
    if (gen === f.gen) {
      f.loading = false;
      $('refreshBtn').classList.remove('spinning');
    }
  }
}

function renderFeed() {
  const f = state.feed;
  const grid = $('trackGrid');
  if (!f.items.length) { grid.innerHTML = ''; f.rendered = 0; return; }
  if (f.rendered === 0) {
    grid.innerHTML = f.items.map((t, i) => trackCard(t, i, { dislikable: t.personalized })).join('');
  } else {
    const fresh = f.items.slice(f.rendered);
    grid.insertAdjacentHTML('beforeend', fresh.map((t, i) => trackCard(t, f.rendered + i, { dislikable: t.personalized })).join(''));
  }
  f.rendered = f.items.length;
  updatePlayingCard();
}

// ---------- 个性化推荐：不感兴趣 / 换一批 ----------

// 播放队列是 playFrom 时的列表副本，当前曲靠下标定位。只有当队列就是这一页列表时才同步增删，
// 否则会误删用户从别的歌单播起来的同名曲目。
function feedQueueIsCurrent() {
  const ctx = state.queueContext;
  return Boolean(ctx && ctx.type === 'feed' && ctx.category === state.feed.category && !state.queueTrimmed);
}

/** 从发现页列表里拿掉一批曲目并重排下标。正在播放的那首留在队列里，播放不中断。 */
function dropFromFeed(bvids) {
  const f = state.feed;
  const gone = new Set(bvids);
  f.items = f.items.filter((t) => !gone.has(t.bvid));
  f.personalizedBvids = (f.personalizedBvids || []).filter((b) => !gone.has(b));
  if (feedQueueIsCurrent()) {
    const cur = state.queue[state.index];
    let removedBefore = 0;
    state.queue = state.queue.filter((t, i) => {
      if (t === cur || !gone.has(t.bvid)) return true;
      if (i < state.index) removedBefore += 1;
      return false;
    });
    state.index = Math.max(0, state.index - removedBefore);
  }
  f.rendered = 0;
  renderFeed();
  syncForYouShuffle();
}

// 「换一批」只在列表头部确实是个性化推荐时出现。
function syncForYouShuffle() {
  $('foryouShuffle').classList.toggle('hidden', !state.feed.personalized || !(state.feed.personalizedBvids || []).length);
}

function dislikeTrack(bvid) {
  if (!Store.dislike(bvid)) return;
  const wasPlaying = state.current && state.current.bvid === bvid;
  dropFromFeed([bvid]);
  // 正在播的就是它：不感兴趣的意思是别放了。队列里没有别的就暂停。
  if (wasPlaying && state.queue.length > 1) nextTrack();
  else if (wasPlaying) audio.pause();
  // 服务端取用候选池时会按最新的 disliked 过滤，不必丢缓存；作废的只是页面里那一份结果。
  forYou.data = null;
  toast('已记录，以后少推荐这类内容');
  ensureFilled();
}

async function shuffleForYou() {
  const f = state.feed;
  if (!f.personalized || f.shuffling) return;
  f.shuffling = true;
  const gen = f.gen;
  const btn = $('foryouShuffle');
  btn.disabled = true;
  btn.textContent = '换一批中...';
  try {
    // 把展示过的都交给服务端排除。服务端从候选池里接着往后取，不会重打上游。
    const data = await apiPost('/api/for-you', { limit: 24, playlistLimit: 8 }, { ...Store.signals(), exclude: (f.seen || []).slice(-300) });
    if (gen !== f.gen) return;
    const tracks = data && !data.cold ? (data.tracks || []) : [];
    const fresh = tracks.filter((t) => t && t.bvid && !f.items.some((x) => x.bvid === t.bvid));
    if (!fresh.length) { toast('暂时没有更多推荐了，稍后再试试'); return; }
    dropFromFeed(f.personalizedBvids);
    for (const t of fresh) { t.personalized = true; (f.personalizedBvids ||= []).push(t.bvid); (f.seen ||= []).push(t.bvid); }
    // 新的一批放回列表头部；如果正从这一页播放，就接在当前曲后面，下一首就是新推荐。
    f.items.unshift(...fresh);
    // 只插入、不动下标：当前曲仍在 state.index，新推荐从下一首开始。
    if (feedQueueIsCurrent()) state.queue.splice(state.index + 1, 0, ...fresh);
    f.rendered = 0;
    renderFeed();
    // dropFromFeed 那一步列表里一度没有推荐，按钮被隐藏过，这里要重新显示。
    syncForYouShuffle();
  } catch (err) {
    if (gen === f.gen) toast('换一批失败：' + err.message, true);
  } finally {
    if (gen === f.gen) {
      f.shuffling = false;
      btn.disabled = false;
      btn.textContent = '换一批';
    }
  }
}
$('foryouShuffle').addEventListener('click', shuffleForYou);

function ensureFilled() {
  if (state.view !== 'discover') return;
  const f = state.feed;
  if (!f.hasMore || f.loading) return;
  const s = $('sentinel').getBoundingClientRect();
  const c = $('content').getBoundingClientRect();
  if (s.top < c.bottom + 200) loadFeed(false);
}

async function loadPlaylists({ refresh = false } = {}) {
  const p = state.playlists;
  const cat = state.category;
  if (p.loading && p.category === cat) return;
  p.loading = true;
  p.category = cat;
  $('playlistSection').classList.remove('hidden');
  $('playlistRow').innerHTML = Array.from({ length: 4 }, () => '<div class="skel skel-row"></div>').join('');
  try {
    // 有口味画像就用个性化候选；冷启动、请求失败或候选为空都回落关键词搜索。
    let data = null;
    try {
      const tasteData = await fetchForYou({ refresh });
      if (cat !== state.category) return;
      const pl = tasteData && tasteData.playlists;
      if (tasteData && !tasteData.cold && pl && ((pl.items || []).length || (pl.compilations || []).length)) {
        data = pl;
        $('playlistSub').textContent = '按你听过的内容与常听 UP 主挑选';
      }
    } catch { /* 回落关键词搜索 */ }
    if (!data) {
      data = await api('/api/playlists', { category: cat, limit: 8 }, nextSignal('playlists'));
      $('playlistSub').textContent = '来自 B 站合集，整单连播';
    }
    if (cat !== state.category) return;
    p.items = data.items || [];
    p.compilations = data.compilations || [];
    if (!p.items.length && !p.compilations.length) { $('playlistSection').classList.add('hidden'); return; }
    $('playlistRow').innerHTML = playlistCards(data);
  } catch (err) {
    if (isAbort(err)) return;
    if (cat !== state.category) return;
    p.items = [];
    $('playlistSection').classList.add('hidden');
  } finally {
    p.loading = false;
  }
}

// ---------- 搜索 ----------

function parseBvid(kw) {
  const m = String(kw).match(/BV[0-9A-Za-z]{10}/);
  return m ? m[0] : null;
}

async function runSearch({ reset = true, manual = false } = {}) {
  const s = state.search;
  const kw = $('searchInput').value.trim();
  if (!kw) { showView('discover'); return; }
  if (!manual && Date.now() < s.cooldown) return;
  const seq = ++s.seq;
  if (reset) { s.items = []; s.rendered = 0; s.page = 0; s.hasMore = false; }
  s.keyword = kw;
  s.loading = true;
  showView('search');
  $('searchTitle').textContent = `“${kw}”`;
  $('searchSub').textContent = '';
  $('searchTabs').querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.type === s.type));
  $('searchOrder').classList.toggle('hidden', s.type !== 'video');
  $('searchGrid').classList.toggle('grid-playlists', s.type === 'playlist');
  if (reset) { renderSkeleton($('searchGrid'), 12); $('searchStatus').textContent = ''; }
  else $('searchStatus').textContent = '加载中...';

  try {
    const signal = nextSignal('search');
    const bvid = parseBvid(kw);
    if (bvid && reset) {
      const local = Store.searchInLibrary(kw);
      let remote = [];
      try { remote = [{ ...await api('/api/resolve', { bvid }, signal), bvid }]; } catch { /* 本地有就显示本地 */ }
      if (seq !== s.seq) return;
      s.items = [...remote, ...local.filter((t) => t.bvid !== bvid)];
      s.hasMore = false;
      $('searchSub').textContent = '识别到 BV 号，已直接解析';
    } else if (s.type === 'playlist') {
      const data = await api('/api/search', { keyword: kw, type: 'playlist', page: s.page + 1 }, signal);
      if (seq !== s.seq) return;
      const fresh = (data.items || []).filter((x) => x && x.bvid && !s.items.some((y) => y.bvid === x.bvid));
      const room = Math.max(0, LIST_LIMIT - s.items.length);
      s.items.push(...fresh.slice(0, room));
      for (const c of data.compilations || []) {
        if (s.items.length >= LIST_LIMIT) break;
        if (c && c.bvid && !s.items.some((y) => y.bvid === c.bvid)) s.items.push(c);
      }
      s.page = data.page || s.page + 1;
      s.hasMore = Boolean(data.hasMore) && fresh.length > 0 && s.items.length < LIST_LIMIT;
    } else {
      const data = await api('/api/search', { keyword: kw, type: 'video', page: s.page + 1, order: s.order }, signal);
      if (seq !== s.seq) return;
      const fresh = (data.items || []).filter((t) => t && t.bvid && !s.items.some((y) => y.bvid === t.bvid));
      const room = Math.max(0, LIST_LIMIT - s.items.length);
      s.items.push(...fresh.slice(0, room));
      s.page = data.page || s.page + 1;
      s.hasMore = Boolean(data.hasMore) && fresh.length > 0 && s.items.length < LIST_LIMIT;
      if (data.total) $('searchSub').textContent = `约 ${fmtViews(data.total)} 条结果`;
    }
    renderSearch(reset);
    $('searchStatus').textContent = s.items.length ? (s.hasMore ? '' : '没有更多了') : '';
  } catch (err) {
    if (isAbort(err)) return;
    if (seq !== s.seq) return;
    s.hasMore = false;
    s.cooldown = Date.now() + 3000;
    if (reset) renderEmpty($('searchGrid'), '搜索失败', err.message);
    $('searchStatus').textContent = '';
    toast('搜索失败：' + err.message, true);
  } finally {
    if (seq === s.seq) s.loading = false;
  }
}

function renderSearch(reset) {
  const s = state.search;
  const grid = $('searchGrid');
  if (!s.items.length) {
    if (reset) renderEmpty(grid, s.type === 'playlist' ? '没有找到歌单' : '没有找到匹配结果', '换个关键词，或粘贴 B 站视频链接');
    return;
  }
  const isPlaylist = s.type === 'playlist';
  const render = isPlaylist ? playlistCard : trackCard;
  const htmlOf = (list, offset) => isPlaylist
    ? playlistCards({ items: list.filter((x) => x.kind !== 'compilation'), compilations: list.filter((x) => x.kind === 'compilation') }, { divider: true })
    : list.map((t, i) => render(t, offset + i)).join('');
  if (reset || s.rendered === 0) {
    grid.innerHTML = htmlOf(s.items, 0);
  } else {
    grid.insertAdjacentHTML('beforeend', htmlOf(s.items.slice(s.rendered), s.rendered));
  }
  s.rendered = s.items.length;
  updatePlayingCard();
}

function loadMoreSearch() {
  const s = state.search;
  if (state.view !== 'search' || s.loading || !s.hasMore) return;
  runSearch({ reset: false, manual: true });
}

// ---------- 歌单详情 ----------

async function openPlaylist(bvid, { bypassCache = false } = {}) {
  if (!bvid) return;
  if (bypassCache) state.playlistCache.delete(bvid);
  // 作废在途搜索。注意不能只改序号：runSearch 的 finally 判断 seq === s.seq，
  // 序号被改后它不会复位 loading，搜索入口会一直卡在「加载中」。
  state.search.seq += 1;
  state.search.loading = false;
  // 序号只是丢弃结果，搜索请求本身还在跑；点进歌单时顺手停掉。
  const searchCtl = abortGroups.get('search');
  if (searchCtl) searchCtl.abort();
  showView('playlist');
  $('playlistHero').innerHTML = '<div class="skel skel-hero-cover"></div><div class="skel skel-hero-main"></div>';
  $('playlistTracks').innerHTML = '';
  state.playlist = { loading: true, seedBvid: bvid, title: '', episodes: [] };
  breadcrumb('歌单');
  renderSubNav();

  let season = state.playlistCache.get(bvid);
  if (!season) {
    try {
      season = await api('/api/season', { bvid }, nextSignal('playlist'));
    } catch (err) {
      if (isAbort(err)) return;
      if (state.playlist?.seedBvid !== bvid) return;
      state.playlistCache.delete(bvid);
      // 拉不到但有收藏快照：用快照撑住页面，不让用户看到一个报错页。
      const snap = Store.getSavedPlaylists().find((p) => p.seedBvid === bvid);
      if (snap) {
        state.playlist = { loading: false, seedBvid: bvid, seasonId: snap.id, title: snap.title, snapshot: true, episodes: [] };
        breadcrumb(snap.title);
        renderSubNav();
        renderPlaylistSnapshot(snap, err);
      } else {
        state.playlist = null;
        $('playlistHero').innerHTML = '';
        renderEmpty($('playlistTracks'), err.kind === 'skip' ? '这个视频不是歌单' : '无法打开歌单', err.message);
      }
      return;
    }
    state.playlistCache.set(bvid, season);
  }
  if (state.playlist?.seedBvid !== bvid || state.view !== 'playlist') return;
  state.playlist = season;
  breadcrumb(season.title);
  renderPlaylistPage(season);
}

function playlistContext(season) {
  return { type: 'playlist', id: season.seasonId, kind: season.kind || 'season', label: season.title };
}

function renderPlaylistSnapshot(snap, err) {
  const img = snap.cover ? `<img src="${escapeHtml(imgUrl(snap.cover))}" alt="">` : '';
  const date = snap.savedAt ? new Date(snap.savedAt).toLocaleDateString('zh-CN') : '';
  $('playlistHero').innerHTML = `
    <div class="hero-cover">${img}</div>
    <div class="hero-body">
      <div class="hero-kicker">收藏快照 · 未能刷新</div>
      <h1 class="hero-title" title="${escapeHtml(snap.title)}">${escapeHtml(snap.title)}</h1>
      <div class="hero-meta"><span>${escapeHtml(snap.author || '')}</span><span>${snap.epCount} ${snap.kind === 'pages' ? '首' : snap.kind === 'compilation' && snap.epCount > 1 ? '首' : snap.kind === 'compilation' ? '段' : '集'}</span>${date ? `<span>收藏于 ${date}</span>` : ''}</div>
      <div class="hero-intro">暂时无法从 B 站刷新集数，内容可能有变动。${escapeHtml(err.message)}</div>
      <div class="hero-actions">
        <button class="btn primary" id="retryPlaylistBtn">${icon('refresh')}重试刷新</button>
        <button class="btn" id="unsavePlaylistBtn">${icon('check')}取消收藏</button>
      </div>
    </div>`;
  $('playlistTracks').innerHTML = renderEmptyText('刷新成功后显示集数');
  $('retryPlaylistBtn').addEventListener('click', () => openPlaylist(snap.seedBvid, { bypassCache: true }));
  $('unsavePlaylistBtn').addEventListener('click', () => {
    Store.toggleSavedPlaylist(snap);
    state.playlist = null;
    showView('discover');
    renderSubNav();
  });
}

function renderPlaylistPage(season) {
  const eps = season.episodes || [];
  const isComp = season.kind === 'compilation';
  const isPages = season.kind === 'pages';
  const multi = isComp && eps.length > 1;
  const total = eps.reduce((acc, e) => acc + (e.duration || 0), 0) || season.duration || 0;
  const chapters = season.chapters || [];
  const saved = Store.isPlaylistSaved(season.seasonId);
  const img = season.cover ? `<img src="${escapeHtml(imgUrl(season.cover))}" alt="">` : '';
  const kicker = isComp
    ? `B 站拼盘 · ${multi ? '按分 P 连播' : '整段播放'}`
    : isPages ? 'B 站分 P 歌单 · 整单连播' : 'B 站合集 · 整单连播';
  const meta = isComp
    ? `${multi ? `<span>${eps.length} 段</span>` : ''}${total ? `<span>时长 ${fmtDuration(total)}</span>` : ''}`
    : `<span>${eps.length} ${isPages ? '首' : '集'}</span>${total ? `<span>约 ${fmtDuration(total)}</span>` : ''}`;
  $('playlistHero').innerHTML = `
    <div class="hero-cover">${img}${icon('play')}</div>
    <div class="hero-body">
      <div class="hero-kicker">${kicker}</div>
      <h1 class="hero-title" title="${escapeHtml(season.title)}">${escapeHtml(season.title)}</h1>
      <div class="hero-meta">
        <span>${escapeHtml(season.author || '')}</span>
        ${meta}
      </div>
      ${season.intro ? `<div class="hero-intro">${escapeHtml(season.intro)}</div>` : ''}
      <div class="hero-actions">
        <button class="btn primary" id="playAllBtn">${icon('play')}播放全部</button>
        <button class="btn${saved ? ' on' : ''}" id="savePlaylistBtn">${icon(saved ? 'check' : 'plus')}${saved ? '已收藏' : '收藏歌单'}</button>
      </div>
    </div>`;
  if (!eps.length) {
    $('playlistTracks').innerHTML = renderEmptyText('这个歌单暂时没有可播放的集数');
  } else if (multi || !isComp) {
    $('playlistTracks').innerHTML = eps.map(trackRow).join('');
  } else {
    // 单 P 拼盘：整段播放，UP 主设了分段就列出来当「曲目」用。
    $('playlistTracks').innerHTML = chapters.length
      ? `<div class="chapter-head">章节 · ${chapters.length} 段 <span>UP 主分段，点击跳转</span></div>` + chapters.map(chapterRow).join('')
      : renderEmptyText('UP 主没有设置分段，整段播放。可用进度条或左右方向键快进。');
  }
  $('playAllBtn').addEventListener('click', () => playFrom(eps, 0, playlistContext(season)));
  $('savePlaylistBtn').addEventListener('click', () => {
    const now = Store.toggleSavedPlaylist({
      id: season.seasonId, kind: season.kind || 'season', seedBvid: season.seedBvid, title: season.title,
      cover: season.cover, author: season.author, epCount: eps.length,
    });
    toast(now ? '已收藏歌单' : '已取消收藏');
    renderPlaylistPage(season);
    renderSubNav();
  });
  renderSubNav();
  updatePlayingCard();
}

function chapterRow(c, i) {
  return `<div class="track-row chapter-row" data-index="${i}" data-from="${Number(c.from) || 0}" title="${escapeHtml(c.title)}">
    <div class="track-num"><span>${String(i + 1).padStart(2, '0')}</span>${icon('play')}</div>
    <div class="track-title">${escapeHtml(c.title)}</div>
    <div class="track-dur">${fmtTime(c.from)}</div>
  </div>`;
}

// 跳到拼盘的某一章：没在放这条就先播，等元数据到了再定位。
function seekTo(bvid, sec) {
  if (state.current?.bvid !== bvid || !audio.src) {
    state.pendingSeek = sec;
    const eps = state.playlist?.episodes || [];
    if (eps.length) playFrom(eps, 0, playlistContext(state.playlist));
    return;
  }
  if (audio.duration) { audio.currentTime = sec; audio.play().catch(() => {}); }
  else state.pendingSeek = sec;
}

function renderEmptyText(text) {
  return `<div class="empty-state full-row">${escapeHtml(text)}</div>`;
}

// ---------- 列表视图：喜欢 / 历史 / 专辑 ----------

const LIST_DEF = {
  liked: {
    title: () => '我喜欢的',
    sub: () => `${Store.getLiked().length} 首`,
    list: () => Store.getLiked(),
    empty: ['还没有喜欢的歌曲', '播放时点底部心形按钮即可收藏'],
  },
  history: {
    title: () => '最近播放',
    sub: () => `${Store.getHistory().length} 首，最多保留 500 条`,
    list: () => Store.getHistory(),
    empty: ['还没有播放记录', '播过的歌会自动记在这里'],
  },
  album: {
    title: () => Store.getAlbum(state.albumId)?.name || '专辑',
    sub: () => `${Store.getAlbum(state.albumId)?.tracks.length || 0} 首`,
    list: () => Store.getAlbum(state.albumId)?.tracks || [],
    empty: ['这个专辑还是空的', '播放时点底部加号即可收藏到这里'],
  },
};

function renderList() {
  const d = LIST_DEF[state.view];
  if (!d) return;
  const list = d.list();
  $('listTitle').textContent = d.title();
  $('listSub').textContent = d.sub();
  // 只有「最近播放」能整体清空，且空列表时不必显示按钮
  $('clearHistoryBtn').classList.toggle('hidden', state.view !== 'history' || !list.length);
  if (!list.length) { renderEmpty($('listGrid'), d.empty[0], d.empty[1]); return; }
  $('listGrid').innerHTML = list.map((t, i) => trackCard(t, i, { removable: state.view === 'album' })).join('');
  updatePlayingCard();
}

// ---------- 喜欢 ----------

function findTrack(bvid) {
  if (state.current?.bvid === bvid) return state.current;
  for (const pool of [state.feed.items, state.search.items, state.queue, Store.getLiked(), Store.getHistory()]) {
    const hit = pool.find((t) => t.bvid === bvid);
    if (hit) return hit;
  }
  for (const a of Store.getAlbums()) {
    const hit = a.tracks.find((t) => t.bvid === bvid);
    if (hit) return hit;
  }
  if (state.playlist?.episodes) {
    const hit = state.playlist.episodes.find((t) => t.bvid === bvid);
    if (hit) return hit;
  }
  return null;
}

function toggleLike(track) {
  if (!track) return;
  const nowLiked = Store.toggleLike(track);
  toast(nowLiked ? '已加入我喜欢的' : '已取消喜欢');
  document.querySelectorAll(`[data-like="${CSS.escape(String(track.bvid || ''))}"]`).forEach((b) => b.classList.toggle('on', nowLiked));
  updateLikeButton();
  renderSubNav();
  if (state.view === 'liked') renderList();
}

// 通用确认弹框。不可逆操作（清空历史、移除曲目）都要过这一道。
let confirmAction = null;

function confirmDialog(title, text, onOk) {
  confirmAction = onOk;
  $('confirmTitle').textContent = title;
  $('confirmText').textContent = text;
  $('confirmModal').classList.remove('hidden');
}

function closeConfirm() {
  confirmAction = null;
  $('confirmModal').classList.add('hidden');
}

// 从专辑移除曲目。数据层早就有 removeFromAlbum，界面一直没入口——加进去就删不掉。
function removeTrackFromAlbum(bvid) {
  if (state.view !== 'album') return;
  const album = Store.getAlbum(state.albumId);
  if (!album) return;
  const track = album.tracks.find((t) => t.bvid === bvid);
  if (!track) return;
  confirmDialog('从专辑移除', `把「${track.title.slice(0, 24)}」从专辑「${album.name}」里移除？这首歌在喜欢与历史里的记录不受影响。`, () => {
    Store.removeFromAlbum(state.albumId, bvid);
    renderList();
    toast('已从专辑移除');
  });
}

function updateLikeButton() {
  const liked = Boolean(state.current && Store.isLiked(state.current.bvid));
  $('likeBtn').classList.toggle('on', liked);
}

// ---------- 播放 ----------

// ---------- 播放队列面板 ----------
// 队列是 playFrom 时复制的一份列表，当前曲靠 state.index 定位。下面四个函数改队列时都要维持这个下标。

function queueLabel() {
  const ctx = state.queueContext;
  return ctx && ctx.label ? ctx.label : '';
}

function renderQueue() {
  const list = state.queue;
  const cur = state.index;
  const upcoming = cur >= 0 ? list.length - 1 - cur : list.length;
  const label = queueLabel();
  const el = $('queueList');
  $('queueSub').textContent = list.length
    ? `${label ? `来自「${label}」 · ` : ''}共 ${list.length} 首${cur >= 0 ? `，还有 ${upcoming} 首待播` : ''}`
    : '';
  /** @type {HTMLButtonElement} */ ($('queueClearBtn')).disabled = upcoming === 0;
  if (!list.length) { renderEmpty(el, '队列为空', '在发现页、歌单或搜索结果里点一首，会按那个顺序排进来'); return; }
  el.innerHTML = list.map((t, i) => {
    const img = t.pic ? `<img src="${escapeHtml(imgUrl(t.pic))}" alt="" loading="lazy">` : '';
    const playing = i === cur;
    return `<div class="queue-row${playing ? ' playing' : ''}" data-i="${i}" data-bvid="${escapeHtml(t.bvid)}">
      <div class="queue-num" title="${playing ? '正在播放' : ''}">${playing ? icon('play') : i + 1}</div>
      <div class="track-thumb">${img}</div>
      <div class="queue-title" title="${escapeHtml(t.title)}">${escapeHtml(t.title)}</div>
      <div class="queue-author">${escapeHtml(t.author || '')}</div>
      <button class="queue-act" data-act="next" data-i="${i}" title="下一首播放"${playing ? ' disabled' : ''}>${icon('next')}</button>
      <button class="queue-act danger" data-act="remove" data-i="${i}" title="从队列移除">${icon('x')}</button>
    </div>`;
  }).join('');
  // 打开或切歌后让当前曲出现在视野里；面板没显示时 scrollIntoView 不会滚动，无害。
  const row = el.querySelector('.queue-row.playing');
  if (row) row.scrollIntoView({ block: 'nearest' });
}

function openQueue() {
  $('queueModal').classList.remove('hidden');
  renderQueue();
}

/** 队列里最后一首也被移走：停掉播放，界面回到「未选择曲目」。 */
function stopPlayback() {
  playSeq += 1;
  if (state.current && state.current.bvid) settleLeaving('');
  stopAudio();
  state.queue = [];
  state.queueSource = [];
  state.queueContext = null;
  state.index = -1;
  state.current = null;
  state.chapters = [];
  renderTicks();
  $('nowTitle').textContent = '未选择曲目';
  $('nowAuthor').textContent = '从发现页或歌单中选择';
  $('cover').style.display = 'none';
  $('coverPlaceholder').classList.remove('hidden');
  setBitrate(null);
  updateLikeButton();
  updatePlayingCard();
  reportTraySoon();
}

/** 从队列移除一首。移除正在播放的那首等于跳过它。 */
function removeFromQueue(i) {
  const list = state.queue;
  if (!Number.isInteger(i) || i < 0 || i >= list.length) return;
  state.queueTrimmed = true;
  const wasCurrent = i === state.index;
  if (wasCurrent && list.length === 1) { stopPlayback(); renderQueue(); return; }
  list.splice(i, 1);
  if (wasCurrent) {
    // 后一首补到当前位置；它原本就是最后一首时回到第一首
    if (state.index >= list.length) state.index = 0;
    playIndex(state.index);
  } else if (i < state.index) {
    state.index -= 1;
  }
  renderQueue();
}

/** 下一首播放：把这一首挪到当前曲后面。没有在播的曲目时直接播它。 */
function playNextInQueue(i) {
  const list = state.queue;
  if (!Number.isInteger(i) || i < 0 || i >= list.length || i === state.index) return;
  if (state.index < 0) { playIndex(i); renderQueue(); return; }
  state.queueTrimmed = true;
  const [track] = list.splice(i, 1);
  const cur = i < state.index ? state.index - 1 : state.index;
  list.splice(cur + 1, 0, track);
  state.index = cur;
  toast(`下一首播放：${track.title}`);
  renderQueue();
}

/** 清空待播：正在播放的那首保留，播完即停。 */
function clearUpcoming() {
  state.queueTrimmed = true;
  if (state.index >= 0) {
    state.queue = [state.queue[state.index]];
    state.index = 0;
  } else {
    state.queue = [];
  }
  renderQueue();
}

$('queueBtn').addEventListener('click', openQueue);
$('closeQueueBtn').addEventListener('click', () => $('queueModal').classList.add('hidden'));
$('queueClearBtn').addEventListener('click', clearUpcoming);
$('queueList').addEventListener('click', (e) => {
  // 操作按钮排在整行之前：点「移除」「下一首播放」不该连带触发播放。
  const act = e.target.closest('[data-act]');
  if (act) {
    const i = Number(act.dataset.i);
    if (act.dataset.act === 'next') playNextInQueue(i);
    else removeFromQueue(i);
    return;
  }
  const row = e.target.closest('.queue-row');
  if (row) playIndex(Number(row.dataset.i));
});

/** Fisher–Yates 洗牌，返回新数组。 */
function shuffled(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * 随机播放不打乱「从哪一首开始」：点的那一首照常先播，它后面的顺序打乱。
 * 这样比每次随机抽一首好——一遍之内不重复，上一首也仍然可用。
 */
function orderForPlayback(list, index) {
  if (!state.shuffle || list.length < 3) return [...list];
  return [...list.slice(0, index + 1), ...shuffled(list.slice(index + 1))];
}

function playFrom(list, index, ctx) {
  if (!list || index < 0 || index >= list.length) return;
  state.queueSource = [...list];
  state.queue = orderForPlayback(list, index);
  state.queueContext = ctx;
  state.queueTrimmed = false;
  state.skipCount = 0;
  playIndex(index);
}

async function resolveTrack(track) {
  const params = { bvid: track.bvid, quality: Store.getSetting('quality') || 'auto' };
  if (track.cid) params.cid = track.cid;
  return api('/api/track', params);
}

function setBitrate(data) {
  if (!data) {
    $('bitrate').textContent = '--';
    $('bitrate').title = '实测码率';
    $('hqTag').classList.add('hidden');
    return;
  }
  const kbps = Math.round((data.bandwidth || 0) / 1000);
  $('bitrate').textContent = kbps ? `${kbps}k` : '--';
  $('bitrate').title = `音轨 ${data.qualityId || ''} · 实测 ${kbps} kbps${data.qualityLabel ? ` · 标称 ${data.qualityLabel}` : ''}`;
  const tag = data.qualityId === 30251 ? '无损' : data.qualityId === 30250 ? '杜比' : '';
  $('hqTag').textContent = tag;
  $('hqTag').classList.toggle('hidden', !tag);
}

function setPlayIcon(playing) {
  $('playBtn').innerHTML = icon(playing ? 'pause' : 'play', playing ? 'is-pause' : '');
}

// 切歌或重新解析前把旧音轨彻底停掉。
// 不停的话，解析期间旧歌还在播而界面已经显示新歌；解析失败后 playPause() 还会误把旧歌暂停，
// 「稍后点播放键重试」的提示也就落空（audio.src 仍是旧地址、audio.error 为 null）。
// 用 removeAttribute + load() 回到空态：不能写 audio.src = ''，那会被解析成文档地址并触发 error 事件。
function stopAudio() {
  captureResume(true); // 先记位置：下一行就把 src 清掉，进度随之归零
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  state.audioRetried = false;
  $('seek').value = '0';
  $('seek').style.setProperty('--pct', '0%');
  $('currentTime').textContent = '0:00';
  $('remainTime').textContent = '';
  setPlayIcon(false);
}

// ---------- 倍速 ----------
// 档位与 store.js 的白名单一致；切换后立刻写盘，重启沿用。
// src 变更后浏览器以 defaultPlaybackRate 为准，所以两个属性都要设。
const RATE_STEPS = [0.75, 1, 1.25, 1.5, 1.75, 2];

/** @param {number} v */
function rateLabel(v) {
  if (v === 1) return '1.0';
  if (v === 2) return '2.0';
  return String(v);
}

function applyRate() {
  const v = Number(Store.getSetting('rate')) || 1;
  audio.defaultPlaybackRate = v;
  audio.playbackRate = v;
  const btn = $('rateBtn');
  btn.querySelector('span').textContent = `${rateLabel(v)}x`;
  btn.classList.toggle('on', v !== 1);
  btn.setAttribute('aria-pressed', v === 1 ? 'false' : 'true');
  btn.title = `播放速度 ${rateLabel(v)}x · 点击切换，Shift+点击恢复 1.0x`;
  const sel = $('rateSelect');
  if (sel) sel.value = String(v);
}

/** @param {number} v @param {boolean} [silent] */
function setRate(v, silent = false) {
  const next = Store.setRate(v);
  applyRate();
  if (!silent) toast(next === 1 ? '播放速度：1.0x（原速）' : `播放速度：${rateLabel(next)}x`);
}

function cycleRate() {
  const cur = Number(Store.getSetting('rate')) || 1;
  const i = RATE_STEPS.indexOf(cur);
  setRate(RATE_STEPS[(i + 1) % RATE_STEPS.length]);
}

// ---------- 断点续播 ----------
// 位置存进 Store.db.resume，key 是 bvid:cid（同一视频的不同分 P 分别记）。
// 本次会话内恢复过的键记进 resumedOnce：切回来再播不重复弹提示。
const RESUME_WRITE_GAP_SEC = 15;
let resumeWriteAt = 0;
const resumedOnce = new Set();

function resumeEnabled() {
  return Store.getSetting('resume') !== false;
}

/** 把当前位置写进库。force 用于暂停 / 切歌 / 退出这些「之后可能不再有 timeupdate」的时刻。 */
function captureResume(force = false) {
  if (!resumeEnabled() || !state.current || !audio.src) return;
  const key = Store.resumeKey(state.current);
  if (!key) return;
  const dur = Number.isFinite(audio.duration) && audio.duration > 0
    ? audio.duration : Number(state.current.duration) || 0;
  const t = audio.currentTime;
  if (!Store.shouldRecord(t, dur)) return;
  if (!force && Math.abs(t - resumeWriteAt) < RESUME_WRITE_GAP_SEC) return;
  resumeWriteAt = t;
  Store.setResume(key, t, dur);
}

/** 开始播某一首时判断要不要续播；元数据还没到时先挂起，等 loadedmetadata 再跳。 */
function queueResume(track) {
  if (!resumeEnabled()) return;
  const key = Store.resumeKey(track);
  if (!key || resumedOnce.has(key)) return;
  const saved = Store.getResume(key);
  if (!saved) return;
  if (!Store.shouldResume(saved.t, saved.dur)) { Store.deleteResume(key); return; }
  if (audio.readyState >= 1 && Number.isFinite(audio.duration) && audio.duration > 0) {
    applyPendingResume({ t: saved.t, key });
    return;
  }
  state.pendingResume = { t: saved.t, key };
}

/** @param {{ t: number, key: string } | null} [pending] */
function applyPendingResume(pending = state.pendingResume || null) {
  if (!pending) return;
  state.pendingResume = null;
  const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  if (!dur) return;
  const t = Math.min(pending.t, Math.max(0, dur - 1));
  if (!Store.shouldResume(t, dur)) return;
  audio.currentTime = t;
  resumedOnce.add(pending.key);
  resumeWriteAt = t;
  toastAction(`从 ${fmtTime(t)} 继续播放`, '从头听', () => { audio.currentTime = 0; resumeWriteAt = 0; });
}

// ---------- 播放统计（个性化推荐的信号） ----------
// 听不够 15 秒就切走算「跳过」；收听时长每 10 秒批量落盘一次，避免每帧触发存储防抖。
const SKIP_SECONDS = 15;
const LISTEN_FLUSH_SEC = 10;
let listenBvid = '';
let listenPending = 0;
let listenLast = 0;

function flushListen() {
  if (listenPending > 0 && listenBvid) Store.addListen(listenBvid, listenPending);
  listenPending = 0;
  listenLast = 0;
}

// 离开上一首时结算。跳过判定必须在 stopAudio() 之前做：它会把进度清零。
function settleLeaving(nextBvid) {
  const prev = state.current;
  if (prev && prev.bvid && prev.bvid !== nextBvid && audio.src && !audio.ended
    && audio.currentTime > 0 && audio.currentTime < SKIP_SECONDS) {
    Store.recordSkip(prev.bvid);
  }
  flushListen();
}

async function playIndex(i, manual = true) {
  const track = state.queue[i];
  if (!track) return;
  const seq = ++playSeq;
  settleLeaving(track.bvid);
  stopAudio(); // 旧音轨立刻停，界面与实际播放状态保持一致
  state.index = i;
  state.current = { ...track };
  state.chapters = [];
  state.audioRetried = false;
  renderTicks();
  if (!$('queueModal').classList.contains('hidden')) renderQueue();
  reportTraySoon(); // 标题先变，不等音轨解析完
  $('nowTitle').textContent = track.title;
  $('nowAuthor').textContent = track.author || '';
  $('cover').style.display = track.pic ? 'block' : 'none';
  $('coverPlaceholder').classList.toggle('hidden', Boolean(track.pic));
  if (track.pic) $('cover').src = imgUrl(track.pic);
  updateLikeButton();
  updatePlayingCard();
  setBitrate(null);
  $('playBtn').classList.add('loading');
  try {
    const data = await resolveTrack(track);
    if (seq !== playSeq) return;
    await startAudio(data, seq);
    if (seq !== playSeq) return;
    if (!state.current.cid && data.cid) state.current.cid = data.cid;
    queueResume(state.current);
    setBitrate(data);
    loadChapters(track.bvid, data.cid);
    Store.addHistory(track);
    // 播放统计与 history 分开记：history 只说「播过」，这里说「播得怎么样」。
    Store.recordPlay({ ...track, cid: state.current.cid || track.cid }, { manual, mid: data.mid || '' });
    renderSubNav();
    if (state.view === 'history') renderList();
    updateMediaSession(track);
  } catch (err) {
    if (seq !== playSeq) return;
    handlePlayFailure(err, track, seq);
  } finally {
    if (seq === playSeq) $('playBtn').classList.remove('loading');
  }
}

async function startAudio(data, seq) {
  audio.src = data.url;
  try {
    await audio.play();
  } catch (e) {
    // 切歌时旧请求会被新的 load 打断（AbortError），这不是失败，静默作废。
    // 少了这道判断，快速连点上一首/下一首会冒出一串未处理的 Promise 拒绝。
    if (seq !== playSeq || e?.name === 'AbortError') return;
    // 媒体加载失败会同时触发 audio 的 error 事件，由那里统一处理（重取一次再决定跳过），这里静默。
    if (audio.error) { const silent = /** @type {any} */ (new Error('media error')); silent.silent = true; throw silent; }
    throw e;
  }
  if (seq === playSeq) state.audioRetried = false;
  // 每次换 src 后重设速率：新资源加载会回到 defaultPlaybackRate。
  if (seq === playSeq) applyRate();
  // 响度均衡的音频图必须在用户手势内第一次建，放在播放成功之后最稳。
  // attach 是幂等的，失败会自己降级成原生播放，这里不需要兜底分支。
  if (seq === playSeq && window.Loudness) window.Loudness.attach(audio);
}

// 连续跳过上限：整张歌单都失效时不能无限循环下去。
const SKIP_LIMIT = 3;

function handlePlayFailure(err, track, seq) {
  setPlayIcon(false);
  if (seq !== playSeq || err?.silent) return;
  if (err.kind === 'skip') {
    state.skipCount = (state.skipCount || 0) + 1;
    markUnavailable(track.bvid);
    if (state.skipCount >= SKIP_LIMIT) {
      toast(`本列表连续 ${SKIP_LIMIT} 首不可用，已停止。${err.message}`, true);
      state.skipCount = 0;
      return;
    }
    toast(`跳过（${err.code || '不可播放'}）：${track.title.slice(0, 24)}`, true);
    if (state.queue.length > 1) nextTrack(false);
    return;
  }
  // retry 类：不切歌，提示后等用户按播放键重试。
  // 音轨已经停掉且地址清空，playPause() 会走「重新解析当前曲目」分支，提示才是真的。
  stopAudio();
  toast(`暂时无法播放（${err.code || 'RETRY'}）：${err.message}。稍后点播放键重试`, true, 5000);
}

function markUnavailable(bvid) {
  document.querySelectorAll(`.track-row[data-bvid="${CSS.escape(String(bvid || ''))}"]`).forEach((/** @type {any} */ el) => {
    el.classList.add('unavailable');
    el.title = '这条不可播放，已自动跳过';
  });
}

async function loadChapters(bvid, cid) {
  if (!bvid || !cid) return;
  const seq = playSeq;
  try {
    const data = await api('/api/chapters', { bvid, cid });
    if (seq !== playSeq) return;
    state.chapters = (data.chapters || []).filter((c) => c.from > 1);
    renderTicks();
  } catch { /* 章节是加分项，没有不影响播放 */ }
}

function renderTicks() {
  const el = $('chapterTicks');
  const dur = audio.duration || state.current?.duration || 0;
  el.textContent = '';
  if (!dur || !state.chapters.length) return;
  // 用 CSSOM 设 left 而不是内联 style 属性：CSP 收紧 style-src 后 HTML 的 style 属性会被拒，
  // 而 el.style.left 这类 CSSOM 操作不受该指令限制。
  for (const c of state.chapters) {
    const tick = document.createElement('i');
    tick.style.left = `${Math.min(99, (c.from / dur) * 100)}%`;
    tick.title = c.title || '';
    el.appendChild(tick);
  }
}

function playPause() {
  if (!audio.src || audio.error) {
    // 没加载过，或上一次加载失败（retry 类错误）：从头解析当前曲目。
    if (state.index >= 0 && state.queue.length) playIndex(state.index);
    else if (state.feed.items.length) playFrom(state.feed.items, 0, { type: 'feed', category: state.category, label: currentCategory().name });
    else toast('当前列表没有曲目', true);
    return;
  }
  if (audio.paused) audio.play().catch((e) => toast('播放失败：' + e.message, true));
  else audio.pause();
}

function nextTrack(manual = true) {
  if (!state.queue.length) return;
  let next = state.index + 1;
  if (next >= state.queue.length) {
    // 队列里只有当前这一首时不绕回去：否则「清空待播」之后列表循环会把它无限重放。
    if ((state.loop === 'list' || manual) && state.queue.length > 1) next = 0;
    else { audio.pause(); return; }
  }
  playIndex(next, manual);
}

function prevTrack() {
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  if (!state.queue.length) return;
  playIndex(state.index <= 0 ? state.queue.length - 1 : state.index - 1);
}

function updateMediaSession(track) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: track.title,
    artist: track.author || 'B 站音乐',
    album: '听潮',
    artwork: track.pic ? [{ src: new URL(imgUrl(track.pic), location.href).href, sizes: '512x512', type: 'image/jpeg' }] : [],
  });
  navigator.mediaSession.setActionHandler('play', () => audio.play());
  navigator.mediaSession.setActionHandler('pause', () => audio.pause());
  navigator.mediaSession.setActionHandler('nexttrack', () => nextTrack());
  navigator.mediaSession.setActionHandler('previoustrack', () => prevTrack());
}

// ---------- 托盘（Electron） ----------

// 采集播放状态供托盘弹窗展示。主进程只缓存不落盘，弹窗渲染前会再转义。
/** @returns {TrayState} */
function collectTrayState() {
  return {
    title: state.current?.title || '',
    author: state.current?.author || '',
    currentTime: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
    duration: Number.isFinite(audio.duration) ? audio.duration : 0,
    playing: !audio.paused,
    volume: audio.volume,
    muted: audio.muted,
    quality: Store.getSetting('quality') || 'auto',
    loop: /** @type {TrayState['loop']} */ (state.loop),
    shuffle: state.shuffle,
    sleepTimer: sleepTimer.mode === 'track' ? 'track' : sleepTimer.mode === 'minutes' ? sleepTimer.minutes : 0,
    queueLength: state.queue.length,
    bg: skinBackgroundColor(),
    view: state.view,
  };
}

let trayReportTimer = null;
let trayTimeTimer = null;

function reportTray() {
  if (!isElectron || !bridge || !bridge.updateTrayState) return;
  bridge.updateTrayState(collectTrayState());
}

// 普通事件合并到 200ms 防抖上报
function reportTraySoon() {
  if (!isElectron || !bridge) return;
  clearTimeout(trayReportTimer);
  trayReportTimer = setTimeout(reportTray, 200);
}

// timeupdate 单独节流到 1 秒
function reportTrayTime() {
  if (!isElectron || !bridge) return;
  if (trayTimeTimer) return;
  trayTimeTimer = setTimeout(() => { trayTimeTimer = null; reportTray(); }, 1000);
}

const TODO_MESSAGES = {
  lyric: '歌词功能将在后续版本提供',
};

// 托盘命令（系统原生菜单 / 主进程转发）：白名单分发到现有函数。网页版没有 bridge，整段不生效。
if (isElectron && bridge && bridge.onTrayCommand) {
  bridge.onTrayCommand((cmd) => {
    if (!cmd || typeof cmd.type !== 'string') return;
    switch (cmd.type) {
      case 'playPause': playPause(); break;
      case 'next': nextTrack(true); break;
      case 'prev': prevTrack(); break;
      case 'volume': {
        const v = Math.min(1, Math.max(0, Number(cmd.value)));
        if (Number.isFinite(v)) {
          audio.volume = v;
          Store.setSetting('volume', v);
          $('volume').value = Math.round(v * 100);
        }
        break;
      }
      case 'mute': toggleMute(); break;
      case 'loop': cycleLoop(); break;
      case 'shuffle': toggleShuffle(); break;
      case 'sleepTimer': setSleepTimer(cmd.value); break;
      case 'openView':
        if (cmd.value === 'liked' || cmd.value === 'discover') showView(cmd.value);
        break;
      case 'settings': openSettings(); break;
      case 'todo':
        if (TODO_MESSAGES[cmd.value]) toast(TODO_MESSAGES[cmd.value]);
        break;
      case 'stop': audio.pause(); break;
    }
  });
}

// ---------- 音频事件 ----------

audio.addEventListener('play', () => { setPlayIcon(true); reportTraySoon(); });
audio.addEventListener('playing', () => { state.skipCount = 0; reportTraySoon(); });
audio.addEventListener('pause', () => { setPlayIcon(false); reportTraySoon(); flushListen(); captureResume(true); });
audio.addEventListener('ended', () => {
  const bvid = state.current?.bvid || '';
  if (bvid) Store.recordFinish(bvid);
  const rkey = state.current ? Store.resumeKey(state.current) : '';
  if (rkey) Store.deleteResume(rkey);
  flushListen();
  // 「播完当前这首」：这首已经放完，不再切下一首。
  if (sleepTimer.mode === 'track') { clearSleepTimer(); toast('定时关闭：已暂停播放'); return; }
  nextTrack(false);
});

// ---------- 定时关闭 ----------
// 按截止时刻判断而不是累减计时：窗口隐藏到托盘后定时器可能被浏览器延后，
// 但只要再触发一次，对照截止时刻仍能得到正确结果。只在本次运行期间有效，不落盘。
const sleepTimer = {
  /** @type {'off' | 'minutes' | 'track'} */
  mode: 'off',
  deadline: 0,
  minutes: 0,
  ticker: /** @type {any} */ (null),
};

function sleepLeftSec() {
  return Math.max(0, Math.ceil((sleepTimer.deadline - Date.now()) / 1000));
}

function applySleepTimer() {
  const btn = $('sleepBtn');
  let label = '定时关闭';
  if (sleepTimer.mode === 'track') label = '播完本曲';
  else if (sleepTimer.mode === 'minutes') {
    const left = sleepLeftSec();
    label = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`;
  }
  btn.querySelector('span').textContent = label;
  btn.classList.toggle('on', sleepTimer.mode !== 'off');
  btn.setAttribute('aria-pressed', sleepTimer.mode === 'off' ? 'false' : 'true');
  btn.title = sleepTimer.mode === 'off' ? '定时关闭' : `定时关闭：${label}（点击修改或取消）`;
  for (const el of $('sleepOptions').querySelectorAll('[data-min]')) {
    const v = el.dataset.min;
    const active = (v === 'track' && sleepTimer.mode === 'track')
      || (v !== 'track' && sleepTimer.mode === 'minutes' && sleepTimer.minutes === Number(v));
    el.classList.toggle('on', active);
  }
  $('sleepOffBtn').disabled = sleepTimer.mode === 'off';
  if (!$('sleepModal').classList.contains('hidden')) {
    $('sleepStatus').textContent = sleepTimer.mode === 'off'
      ? '到点后暂停播放。只在本次运行期间有效，重启后需要重新设置。'
      : (sleepTimer.mode === 'track'
        ? '当前这首播完后暂停。'
        : `将在 ${sleepLeftSec() > 90 ? `${Math.ceil(sleepLeftSec() / 60)} 分钟` : `${sleepLeftSec()} 秒`}后暂停播放。`);
  }
}

function tickSleepTimer() {
  if (sleepTimer.mode !== 'minutes') return;
  applySleepTimer();
  if (sleepLeftSec() > 0) return;
  clearSleepTimer();
  audio.pause();
  toast('定时关闭：已暂停播放');
}

/** value：分钟数（正整数）、'track'（播完当前这首）或 0（取消）。 */
function setSleepTimer(value) {
  clearInterval(sleepTimer.ticker);
  sleepTimer.ticker = null;
  if (value === 'track') {
    sleepTimer.mode = 'track';
    sleepTimer.minutes = 0;
    sleepTimer.deadline = 0;
  } else {
    const minutes = Math.floor(Number(value));
    if (!Number.isFinite(minutes) || minutes <= 0) { clearSleepTimer(); return; }
    sleepTimer.mode = 'minutes';
    sleepTimer.minutes = Math.min(minutes, 24 * 60);
    sleepTimer.deadline = Date.now() + sleepTimer.minutes * 60000;
    sleepTimer.ticker = setInterval(tickSleepTimer, 1000);
  }
  applySleepTimer();
  $('sleepModal').classList.add('hidden');
  toast(sleepTimer.mode === 'track' ? '定时关闭：播完当前这首' : `定时关闭：${sleepTimer.minutes} 分钟后暂停`);
  reportTraySoon();
}

function clearSleepTimer(silent = false) {
  clearInterval(sleepTimer.ticker);
  sleepTimer.ticker = null;
  const was = sleepTimer.mode !== 'off';
  sleepTimer.mode = 'off'; sleepTimer.deadline = 0; sleepTimer.minutes = 0;
  applySleepTimer();
  reportTraySoon();
  if (was && !silent) toast('已取消定时关闭');
}

$('sleepBtn').addEventListener('click', () => {
  applySleepTimer();
  $('sleepModal').classList.remove('hidden');
});
$('closeSleepBtn').addEventListener('click', () => $('sleepModal').classList.add('hidden'));
$('sleepOffBtn').addEventListener('click', () => clearSleepTimer());
$('sleepOptions').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-min]');
  if (btn) setSleepTimer(btn.dataset.min === 'track' ? 'track' : Number(btn.dataset.min));
});
applySleepTimer();
audio.addEventListener('seeked', reportTraySoon);
audio.addEventListener('volumechange', reportTraySoon);
audio.addEventListener('loadedmetadata', () => {
  if (state.pendingSeek != null && Number.isFinite(audio.duration)) {
    audio.currentTime = Math.min(state.pendingSeek, Math.max(0, audio.duration - 1));
    state.pendingSeek = null;
  }
  applyPendingResume();
  renderTicks();
  reportTraySoon();
});
// 音轨地址有时效。第一次失败重取一次；重取后仍失败按 skip 走跳过逻辑。
audio.addEventListener('error', () => {
  if (!audio.src || !state.current) return;
  const seq = playSeq;
  const giveUp = (message) => handlePlayFailure({ kind: 'skip', code: 'UPSTREAM', message }, state.current, seq);
  if (state.audioRetried) { giveUp('音轨加载失败'); return; }
  state.audioRetried = true;
  toast('音轨可能已过期，正在重新获取...');
  resolveTrack(state.current).then((data) => {
    if (seq !== playSeq) return;
    setBitrate(data);
    return startAudio(data, seq);
  }).catch((e) => {
    if (seq !== playSeq) return;
    if (e.silent) return; // 等本次的 error 事件进来，走 giveUp
    handlePlayFailure(e, state.current, seq);
  });
});
audio.addEventListener('timeupdate', () => {
  const pct = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
  $('seek').value = Math.round(pct * 10);
  $('seek').style.setProperty('--pct', `${pct}%`);
  $('currentTime').textContent = audio.duration ? fmtTime(audio.currentTime) : '0:00';
  $('remainTime').textContent = audio.duration ? `-${fmtTime(audio.duration - audio.currentTime)}` : '';
  reportTrayTime();
  // 累计实际收听时长。拖回去重播的部分不重复计：只有进度往前走才累加。
  const bvid = state.current?.bvid || '';
  if (bvid !== listenBvid) { flushListen(); listenBvid = bvid; }
  if (bvid && !audio.paused) {
    const delta = audio.currentTime - listenLast;
    if (delta > 0 && delta < 5) listenPending += delta;
  }
  listenLast = audio.currentTime;
  if (listenPending >= LISTEN_FLUSH_SEC) flushListen();
  captureResume(false);
});

// ---------- 事件绑定 ----------

document.querySelectorAll('.nav-item').forEach((/** @type {any} */ btn) => {
  btn.addEventListener('click', () => showView(btn.dataset.view));
});
$('playlistNav').addEventListener('click', (e) => {
  const item = e.target.closest('[data-pl]');
  if (item) openPlaylist(item.dataset.pl);
});
$('albumNav').addEventListener('click', (e) => {
  const item = e.target.closest('[data-album]');
  if (item) { state.albumId = item.dataset.album; showView('album'); }
});
$('albumNav').addEventListener('contextmenu', (e) => {
  const item = e.target.closest('[data-album]');
  if (!item) return;
  e.preventDefault();
  const album = Store.getAlbum(item.dataset.album);
  if (!album || album.id === 'default') return;
  albumModalMode = 'edit';
  editingAlbumId = album.id;
  $('albumModalTitle').textContent = '编辑专辑';
  $('albumNameInput').value = album.name;
  $('deleteAlbumBtn').classList.remove('hidden');
  $('albumModal').classList.remove('hidden');
});

document.querySelectorAll('.chips').forEach((el) => el.addEventListener('click', (/** @type {any} */ e) => {
  const chip = e.target.closest('[data-cat]');
  if (chip) selectCategory(chip.dataset.cat);
}));

$('backBtn').addEventListener('click', () => {
  const target = SECTION[state.prevView] ? state.prevView : 'discover';
  showView(target === 'playlist' || target === 'search' ? 'discover' : target);
});

$('trackGrid').addEventListener('click', (e) => {
  const like = e.target.closest('[data-like]');
  if (like) { toggleLike(findTrack(like.dataset.like)); return; }
  // 同理排在 .card 之前：点「不感兴趣」不该连带触发播放。
  const dislike = e.target.closest('[data-dislike]');
  if (dislike) { dislikeTrack(dislike.dataset.dislike); return; }
  const card = e.target.closest('.card');
  if (card) playFrom(state.feed.items, Number(card.dataset.index), { type: 'feed', category: state.category, order: state.feed.order, label: currentCategory().name });
});

$('playlistRow').addEventListener('click', (e) => {
  const card = e.target.closest('[data-bvid]');
  if (card) openPlaylist(card.dataset.bvid);
});

$('searchGrid').addEventListener('click', (e) => {
  const like = e.target.closest('[data-like]');
  if (like) { toggleLike(findTrack(like.dataset.like)); return; }
  const pl = e.target.closest('.pl-card');
  if (pl) { openPlaylist(pl.dataset.bvid); return; }
  const card = e.target.closest('.card');
  if (card) playFrom(state.search.items, Number(card.dataset.index), { type: 'search', keyword: state.search.keyword, label: `搜索 ${state.search.keyword}` });
});

$('playlistTracks').addEventListener('click', (e) => {
  const chapter = e.target.closest('.chapter-row');
  if (chapter && state.playlist?.seedBvid) { seekTo(state.playlist.seedBvid, Number(chapter.dataset.from)); return; }
  const row = e.target.closest('.track-row');
  if (!row || !state.playlist?.episodes) return;
  playFrom(state.playlist.episodes, Number(row.dataset.index), playlistContext(state.playlist));
});

$('listGrid').addEventListener('click', (e) => {
  const like = e.target.closest('[data-like]');
  if (like) { toggleLike(findTrack(like.dataset.like)); return; }
  // 移除分支必须排在 .card 之前：点移除不该连带触发播放。
  const rm = e.target.closest('[data-remove]');
  if (rm) { removeTrackFromAlbum(rm.dataset.remove); return; }
  const card = e.target.closest('.card');
  if (card) {
    const d = LIST_DEF[state.view];
    if (d) playFrom(d.list(), Number(card.dataset.index), { type: 'list', id: state.view, label: d.title() });
  }
});

// 搜索：回车或点搜索按钮才触发。
// 早先「停止输入 600ms 后自动搜」在输入「周杰伦」这类分段输入时会连打 3 次上游，
// 服务端缓存 key 含关键词帮不上忙，风控概率与体验双输。
$('searchInput').addEventListener('input', () => {
  $('searchClear').classList.toggle('hidden', !$('searchInput').value);
});
function triggerSearch() {
  runSearch({ reset: true, manual: true }); // 关键词为空时 runSearch 自己回发现页，不打上游
}
$('searchBtn').addEventListener('click', triggerSearch);
$('searchInput').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  triggerSearch();
});
$('searchClear').addEventListener('click', () => {
  $('searchInput').value = '';
  $('searchClear').classList.add('hidden');
  state.search.cooldown = 0;
  showView('discover');
});
$('searchTabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.tab');
  if (!tab || tab.dataset.type === state.search.type) return;
  state.search.type = tab.dataset.type;
  runSearch({ reset: true, manual: true });
});
$('searchOrder').addEventListener('change', (e) => {
  state.search.order = e.target.value;
  runSearch({ reset: true, manual: true });
});

// 发现页排序。切换后整个列表重置：两种排序的结果不能混在同一个队列里。
$('feedOrder').addEventListener('change', (e) => {
  const order = e.target.value;
  Store.setSetting('feedOrder', order);
  state.feed.order = order;
  resetFeed();
  loadFeed(true);
  loadPlaylists();
});

$('refreshBtn').addEventListener('click', () => {
  state.search.cooldown = 0;
  // 刷新要真的绕过缓存，否则降级结果会被缓存锁住，按钮点了等于没点。
  if (state.view === 'discover') selectCategory(state.category, { force: true, refresh: true });
  else if (state.view === 'search') runSearch({ reset: true, manual: true });
  else if (state.view === 'playlist' && state.playlist?.seedBvid) openPlaylist(state.playlist.seedBvid, { bypassCache: true });
  else if (LIST_DEF[state.view]) renderList();
});

const io = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    if (en.target.id === 'sentinel' && state.view === 'discover') loadFeed(false);
    if (en.target.id === 'searchSentinel' && state.view === 'search') loadMoreSearch();
  }
}, { root: $('content'), rootMargin: '240px' });
io.observe($('sentinel'));
io.observe($('searchSentinel'));

$('playBtn').addEventListener('click', playPause);
$('nextBtn').addEventListener('click', () => nextTrack());
$('prevBtn').addEventListener('click', prevTrack);
$('seek').addEventListener('input', (e) => {
  if (audio.duration) audio.currentTime = (Number(e.target.value) / 1000) * audio.duration;
});
$('volume').addEventListener('input', (e) => {
  audio.volume = Number(e.target.value) / 100;
  Store.setSetting('volume', audio.volume);
});
function toggleMute() {
  audio.muted = !audio.muted;
  $('muteBtn').innerHTML = icon(audio.muted ? 'volume-x' : 'volume');
  $('muteBtn').classList.toggle('on', audio.muted);
}
$('muteBtn').addEventListener('click', toggleMute);
function applyShuffle() {
  $('shuffleBtn').classList.toggle('on', state.shuffle);
  $('shuffleBtn').setAttribute('aria-pressed', state.shuffle ? 'true' : 'false');
  $('shuffleBtn').title = `随机播放：${state.shuffle ? '开' : '关'}（点击切换）`;
}

/** 开关随机播放时只调整「还没播的那一段」，已经播过的和正在播的保持原位。 */
function toggleShuffle() {
  state.shuffle = !state.shuffle;
  Store.setSetting('shuffle', state.shuffle);
  const cur = state.index;
  if (cur >= 0 && state.queue.length > 2) {
    const head = state.queue.slice(0, cur + 1);
    const rest = state.queue.slice(cur + 1);
    if (state.shuffle) {
      state.queue = [...head, ...shuffled(rest)];
    } else {
      // 按入队时的原始顺序还原；中途被移走或后加进来的曲目排在后面，保持相对顺序
      const source = state.queueSource || [];
      state.queue = [...head, ...rest
        .map((t, i) => ({ t, i, rank: source.findIndex((s) => s.bvid === t.bvid) }))
        .sort((a, b) => (a.rank + 1 || rest.length) - (b.rank + 1 || rest.length) || a.i - b.i)
        .map((x) => x.t)];
    }
  }
  applyShuffle();
  if (!$('queueModal').classList.contains('hidden')) renderQueue();
  toast(state.shuffle ? '随机播放已开启' : '随机播放已关闭');
  reportTraySoon();
}
$('shuffleBtn').addEventListener('click', toggleShuffle);

function cycleLoop() {
  cycleLoopTo(state.loop === 'list' ? 'single' : state.loop === 'single' ? 'none' : 'list');
}
function cycleLoopTo(next) {
  state.loop = next;
  applyLoop();
  Store.setSetting('loop', next);
  $('setLoop').value = next;
  reportTraySoon();
}
$('setLoop').addEventListener('change', (e) => {
  const v = e.target.value;
  if (v !== 'list' && v !== 'single' && v !== 'none') return;
  cycleLoopTo(v);
  toast(`循环方式：${$('setLoop').selectedOptions[0].textContent}`);
});
$('loopBtn').addEventListener('click', cycleLoop);
$('rateBtn').addEventListener('click', (e) => {
  // Shift+点击直接回原速：比一路循环点回去快，也不占快捷键。
  if (e.shiftKey) { setRate(1); return; }
  cycleRate();
});
$('rateSelect').addEventListener('change', (e) => setRate(Number(e.target.value)));
$('resumeToggle').addEventListener('change', (e) => {
  Store.setSetting('resume', Boolean(e.target.checked));
  toast(e.target.checked ? '断点续播已开启' : '断点续播已关闭');
});
$('loudnessToggle').addEventListener('change', (e) => {
  const on = Boolean(e.target.checked);
  const api = window.Loudness;
  if (on && (!api || !api.attach(audio))) {
    e.target.checked = false;
    Store.setSetting('normalizeLoudness', false);
    toast('这台设备用不了响度均衡，已保持关闭', true);
    return;
  }
  Store.setSetting('normalizeLoudness', on);
  if (api) api.setEnabled(on);
  toast(on ? '响度均衡已开启（首次可能有一次短暂静音）' : '响度均衡已关闭');
});
function applyLoop() {
  const map = { list: ['repeat', '列表循环'], single: ['repeat-1', '单曲循环'], none: ['repeat-off', '不循环'] };
  const [ic, label] = map[state.loop] || map.list;
  $('loopBtn').innerHTML = `${icon(ic)}<span>${label}</span>`;
  $('loopBtn').title = `循环模式：${label}（点击切换）`;
  audio.loop = state.loop === 'single';
}
function setQuality(value) {
  Store.setSetting('quality', value);
  $('quality').value = value;
  $('setQuality').value = value;
  toast('音质已切换，下一首生效');
  reportTraySoon();
}
$('quality').addEventListener('change', (e) => setQuality(e.target.value));
$('setQuality').addEventListener('change', (e) => setQuality(e.target.value));
$('likeBtn').addEventListener('click', () => toggleLike(state.current));
$('favBtn').addEventListener('click', showFavModal);
$('closeFavBtn').addEventListener('click', () => $('favModal').classList.add('hidden'));
$('favModal').addEventListener('click', (e) => {
  if (e.target === $('favModal')) return $('favModal').classList.add('hidden');
  const item = e.target.closest('[data-fav]');
  if (item && state.current) {
    const ok = Store.addToAlbum(item.dataset.fav, state.current);
    toast(ok ? '已收藏到专辑' : '这个专辑里已经有了');
    renderSubNav();
    if (state.view === 'album') renderList();
  }
});

function showFavModal() {
  const cur = state.current;
  if (!cur) return toast('还没有正在播放的歌曲', true);
  $('favAlbumList').innerHTML = Store.getAlbums().map((a) => {
    const has = Store.isInAlbum(a.id, cur.bvid);
    return `<button class="fav-album-item" data-fav="${escapeHtml(a.id)}">
      <span>${escapeHtml(a.name)}</span><span class="nav-count">${a.tracks.length}</span>
      <span class="check">${has ? icon('check') + '已收藏' : ''}</span>
    </button>`;
  }).join('');
  $('favModal').classList.remove('hidden');
}

// 专辑弹窗
let albumModalMode = 'create';
let editingAlbumId = null;
$('newAlbumBtn').addEventListener('click', () => {
  albumModalMode = 'create';
  editingAlbumId = null;
  $('albumModalTitle').textContent = '新建专辑';
  $('albumNameInput').value = '';
  $('deleteAlbumBtn').classList.add('hidden');
  $('albumModal').classList.remove('hidden');
  $('albumNameInput').focus();
});
$('cancelAlbumBtn').addEventListener('click', () => $('albumModal').classList.add('hidden'));
$('confirmAlbumBtn').addEventListener('click', () => {
  const name = $('albumNameInput').value.trim();
  if (!name) return toast('请输入专辑名称', true);
  if (albumModalMode === 'create') {
    const album = Store.createAlbum(name);
    toast('专辑已创建');
    state.albumId = album.id;
    showView('album');
  } else {
    Store.renameAlbum(editingAlbumId, name);
    toast('已重命名');
    if (state.view === 'album') renderList();
  }
  $('albumModal').classList.add('hidden');
  renderSubNav();
});
$('albumNameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('confirmAlbumBtn').click(); });
$('deleteAlbumBtn').addEventListener('click', () => {
  if (!editingAlbumId) return;
  if (!confirm('确定删除这个专辑吗？专辑内的歌曲不会被删除。')) return;
  Store.deleteAlbum(editingAlbumId);
  $('albumModal').classList.add('hidden');
  toast('专辑已删除');
  showView('discover');
});

// ---------- B 站登录（扫码优先，手填兜底） ----------

// 把手填内容整理成「SESSDATA=值」；认不出来返回 null。
function normalizeCookie(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  const m = s.match(/SESSDATA=([^;\s]+)/);
  if (m) return `SESSDATA=${m[1]}`;
  if (/^[\w%.~!*-]+$/.test(s)) return `SESSDATA=${s}`;
  return null;
}

function isLoginReady() {
  return Boolean(Store.getSetting('cookie') && Store.getSetting('loginUser'));
}

function renderLoginBox() {
  const box = $('loginBox');
  if (isLoginReady()) {
    const u = Store.getSetting('loginUser');
    // 头像容器始终有底色和首字母；真实头像加载成功才盖上去，失败就露出首字母。
    const avatar = `<div class="avatar">${u.face ? `<img src="${escapeHtml(imgUrl(u.face))}" alt="">` : ''}<span>${escapeHtml((u.uname || 'B').slice(0, 1))}</span></div>`;
    box.innerHTML = `
      <div class="login-user">
        ${avatar}
        <div class="login-user-body">
          <div class="login-name">${escapeHtml(u.uname || '已登录')}${u.vip ? '<span class="vip-tag">大会员</span>' : ''}</div>
          <div class="login-sub">已登录 · 凭证只保存在本机，不进备份文件</div>
        </div>
        <button id="logoutBtn" class="btn ghost">退出登录</button>
      </div>`;
    $('logoutBtn').addEventListener('click', () => {
      clearLogin();
      renderLoginBox();
      toast('已退出登录，恢复匿名请求');
    });
    return;
  }
  box.innerHTML = `
    <button id="qrLoginBtn" class="btn primary" title="用手机 B 站 App 扫一下，不用复制任何内容">${icon('qr')}扫码登录</button>`;
  $('qrLoginBtn').addEventListener('click', openQrLogin);
}

// 清掉本机凭证，并让后端把已登记音轨上的旧 Cookie 一并抹掉：
// 否则退出登录后，正在播放的曲目还会带着旧 SESSDATA 请求上游。
function clearLogin() {
  Store.setSetting('cookie', '');
  Store.setSetting('loginUser', null);
  fetch('/api/logout', { method: 'POST' }).catch(() => {});
}

// 打开设置时顺带校验一次登录态：过期就清掉，免得带着失效凭证到处请求。
async function refreshLoginStatus() {
  if (!Store.getSetting('cookie')) { renderLoginBox(); return; }
  try {
    const r = await api('/api/login/status');
    if (r.isLogin) {
      Store.setSetting('loginUser', r.user);
    } else {
      clearLogin();
      toast('B 站登录已失效，已切回匿名请求');
    }
  } catch { /* 网络问题不动现有状态 */ }
  renderLoginBox();
}

const QR_POLL_MS = 2000;
const qr = { key: '', seq: 0, timer: /** @type {any} */ (null), polling: false, expiresAt: 0, errors: 0 };

function stopQrPolling() {
  clearTimeout(qr.timer);
  clearInterval(qr.timer);
  qr.timer = null;
}

function setQrStatus(text, kind = '') {
  const el = $('qrStatus');
  el.className = `qr-status ${kind}`.trim();
  el.textContent = text;
}

function setQrExpired() {
  stopQrPolling();
  qr.key = '';
  $('qrStage').classList.add('stale');
  setQrStatus('二维码已过期，点击这里刷新', 'error');
}

function setQrError(message) {
  stopQrPolling();
  qr.key = '';
  $('qrStage').classList.add('stale');
  setQrStatus(`${message}，点击这里重试`, 'error');
}

async function startQrLogin() {
  const seq = ++qr.seq;
  stopQrPolling();
  qr.key = ''; qr.polling = false; qr.errors = 0;
  const stage = $('qrStage');
  stage.classList.remove('stale', 'success');
  stage.innerHTML = `<div class="qr-loading">${icon('refresh')}</div>`;
  setQrStatus('正在获取二维码...');
  try {
    const data = await api('/api/login/qrcode');
    if (seq !== qr.seq) return;
    qr.key = data.qrcodeKey;
    qr.expiresAt = Date.now() + (data.expiresIn || 180) * 1000;
    // 库的 margin 单位是像素，规范要求四周留 4 个模块的空白。
    const code = qrcode(0, 'M');
    code.addData(data.url, 'Byte');
    code.make();
    stage.innerHTML = `<img class="qr-img" alt="B 站登录二维码" src="${code.createDataURL(6, 24)}">`;
    setQrStatus('打开手机 B 站 App，扫一扫');
    qr.timer = setInterval(pollQrLogin, QR_POLL_MS);
  } catch (err) {
    if (seq !== qr.seq) return;
    stage.classList.add('stale');
    setQrError(`获取二维码失败：${err.message}`);
  }
}

async function pollQrLogin() {
  if (!qr.key || qr.polling) return;
  if (Date.now() > qr.expiresAt) { setQrExpired(); return; }
  qr.polling = true;
  const seq = qr.seq;
  try {
    const r = await api('/api/login/poll', { qrcodeKey: qr.key });
    if (seq !== qr.seq) return;
    qr.errors = 0;
    if (r.status === 'scanned') { setQrStatus('已扫码，请在手机上确认', 'scanned'); return; }
    if (r.status === 'expired') { setQrExpired(); return; }
    if (r.status === 'success') {
      stopQrPolling();
      qr.key = '';
      Store.setSetting('cookie', r.cookie);
      Store.setSetting('loginUser', r.user);
      stageSuccess(r.user);
    }
  } catch (err) {
    if (seq !== qr.seq) return;
    qr.errors += 1;
    // 偶发失败继续轮询；连续失败才停下，避免把网络抖动误报成二维码问题。
    if (qr.errors >= 3) setQrError(`查询扫码结果失败：${err.message}`);
  } finally {
    qr.polling = false;
  }
}

function stageSuccess(user) {
  const stage = $('qrStage');
  stage.classList.remove('stale');
  stage.classList.add('success');
  stage.innerHTML = `<div class="qr-done">${icon('check')}</div>`;
  setQrStatus(`登录成功，欢迎 ${user.uname || ''}`, 'success');
  renderLoginBox();
  const seq = qr.seq;
  setTimeout(() => {
    if (seq === qr.seq) $('qrModal').classList.add('hidden');
  }, 1400);
}

function openQrLogin() {
  $('settingsModal').classList.add('hidden');
  $('qrModal').classList.remove('hidden');
  startQrLogin();
}

function closeQrLogin() {
  qr.seq += 1;
  stopQrPolling();
  qr.key = '';
  $('qrModal').classList.add('hidden');
}

// 设置弹窗
// ---------- 皮肤 ----------
/** @type {SkinEntry[]} 页面启动时从本地服务取一次，设置页打开时再刷新 */
let skinList = [];

function loadStyleLink(id, href) {
  return new Promise((resolve) => {
    // 每次都新建链接：给已经加载完的 <link> 换地址时样式会生效，但不会再触发 load，切换就会一直等。
    document.getElementById(id)?.remove();
    const link = document.createElement('link');
    link.id = id;
    link.rel = 'stylesheet';
    link.setAttribute('data-skin', '');
    const finish = (ok) => { link.removeEventListener('load', onLoad); link.removeEventListener('error', onErr); resolve(ok); };
    const onLoad = () => finish(true);
    const onErr = () => { link.remove(); finish(false); };
    link.addEventListener('load', onLoad);
    link.addEventListener('error', onErr);
    link.href = href;
    document.head.appendChild(link);
  });
}

async function fetchSkins() {
  const res = await fetch('/api/skins', { headers: apiHeaders() });
  const data = await unwrap(res);
  skinList = Array.isArray(data.skins) ? data.skins : [];
  return skinList;
}

/** 切换皮肤：换根元素标记与样式链接，不刷新页面，播放不中断。加载失败时回落到默认皮肤。 */
async function applySkin(id) {
  const target = id && id !== 'default' ? id : null;
  if (!target) {
    document.documentElement.removeAttribute('data-skin');
    for (const link of document.querySelectorAll('link[data-skin]')) link.remove();
    Store.setSetting('skin', 'default');
    reportTray();
    return true;
  }
  const entry = skinList.find((s) => s.id === target);
  document.documentElement.dataset.skin = target;
  const stamp = Date.now(); // 皮肤文件不缓存；重新导入同名皮肤后也能立刻看到新样式
  if (!await loadStyleLink('skinTheme', `/skins/${target}/theme.css?v=${stamp}`)) {
    toast(`皮肤「${entry ? entry.name : target}」加载失败，已回到默认皮肤`);
    return applySkin('default');
  }
  // 不在列表里（例如刚被删除）时也试一次补充样式，没有这个文件就忽略
  if (!entry || entry.hasStyle) await loadStyleLink('skinExtra', `/skins/${target}/style.css?v=${stamp}`);
  else $('skinExtra')?.remove();
  Store.setSetting('skin', target);
  reportTray();
  return true;
}

function skinBackgroundColor() {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  return /^#[0-9a-fA-F]{6}$/.test(v) ? v : '';
}

function renderSkins() {
  const box = $('skinList');
  box.textContent = '';
  let current = Store.getSetting('skin') || 'default';
  for (const s of skinList) {
    const item = document.createElement('div');
    item.className = 'skin-item' + (s.id === current ? ' on' : '');
    item.setAttribute('role', 'listitem');
    // 有预览图用预览图（默认皮肤是程序自带的一张截图）；没有就用清单里的底色和强调色拼个色块，不留坏图
    const shot = s.hasPreview
      ? (() => { const img = document.createElement('img'); img.className = 'skin-preview'; img.alt = ''; img.src = s.id === 'default' ? '/skin-default.png' : `/skins/${s.id}/preview.png?v=${Date.now()}`; return img; })()
      : (() => { const sw = document.createElement('div'); sw.className = 'skin-preview'; sw.style.background = `linear-gradient(135deg, ${s.bg} 0 58%, ${s.accent} 58% 100%)`; return sw; })();
    const meta = document.createElement('div');
    meta.className = 'skin-meta';
    const name = document.createElement('div');
    name.className = 'skin-name';
    name.textContent = s.name + (s.id === current ? '（使用中）' : '');
    const sub = document.createElement('div');
    sub.className = 'skin-sub';
    sub.textContent = [s.author, s.version, s.builtin ? '内置' : '', s.desc].filter(Boolean).join(' · ');
    meta.append(name, sub);
    const act = document.createElement('div');
    act.className = 'skin-act';
    if (s.id !== current) {
      const use = document.createElement('button');
      use.className = 'btn ghost';
      use.textContent = '应用';
      use.addEventListener('click', async () => { await applySkin(s.id); renderSkins(); });
      act.appendChild(use);
    }
    if (s.id !== 'default') {
      const exp = document.createElement('button');
      exp.className = 'btn ghost';
      exp.textContent = '导出';
      exp.addEventListener('click', () => {
        const a = document.createElement('a');
        a.href = `/api/skins/export?id=${encodeURIComponent(s.id)}`;
        a.download = `tingchao-skin-${s.id}.zip`;
        a.click();
      });
      act.appendChild(exp);
    }
    if (!s.builtin) {
      const del = document.createElement('button');
      del.className = 'btn ghost';
      del.textContent = '删除';
      del.addEventListener('click', async () => {
        try {
          await apiPost('/api/skins/delete', {}, { id: s.id });
          if (s.id === current) await applySkin('default');
          current = Store.getSetting('skin') || 'default';
          toast(`已删除皮肤「${s.name}」`);
          await fetchSkins();
          renderSkins();
        } catch (err) { toast(err.message || '删除皮肤失败', true); }
      });
      act.appendChild(del);
    }
    item.append(shot, meta, act);
    box.appendChild(item);
  }
}

$('skinImportBtn').addEventListener('click', () => $('skinImportFile').click());
$('skinImportFile').addEventListener('change', async (e) => {
  const file = /** @type {HTMLInputElement} */ (e.target).files?.[0];
  /** @type {HTMLInputElement} */ (e.target).value = '';
  if (!file) return;
  try {
    const res = await fetch('/api/skins/import', { method: 'POST', headers: apiHeaders(), body: await file.arrayBuffer() });
    const data = await unwrap(res);
    await fetchSkins();
    await applySkin(data.skin.id);
    renderSkins();
    toast(`已导入并启用皮肤「${data.skin.name}」`);
  } catch (err) {
    toast(`导入失败：${err.message || '皮肤包无效'}`, true, 6000);
  }
});

// ---------- 设置页：左栏分类、搜索、记住上次位置 ----------
const SETTINGS_ICONS = { play: 'music', look: 'disc', data: 'list', account: 'qr' };
/** 本次运行期间上次停留的分类；不写入数据文件。 */
let settingsLastKey = 'play';
let settingsScrollTick = false;
/** 点了某个分类后记住它：内容不够长时那个分类可能滚不到顶上，高亮仍以点了的为准，直到用户自己滚动。 */
let settingsLockKey = '';

/** @returns {HTMLElement[]} */
function settingsSections() {
  return /** @type {HTMLElement[]} */ ([...document.querySelectorAll('#settingsPane .settings-section')]);
}

function renderSettingsNav() {
  const box = $('settingsNav');
  box.textContent = '';
  for (const sec of settingsSections()) {
    const key = /** @type {HTMLElement} */ (sec).dataset.key || '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'settings-nav-item' + (key === settingsLastKey ? ' on' : '');
    btn.dataset.key = key;
    btn.innerHTML = icon(SETTINGS_ICONS[/** @type {keyof typeof SETTINGS_ICONS} */ (key)] || 'settings');
    const label = document.createElement('span');
    label.textContent = /** @type {HTMLElement} */ (sec).dataset.title || key;
    btn.appendChild(label);
    btn.addEventListener('click', () => { settingsLockKey = key; openSettingsSection(key); });
    box.appendChild(btn);
  }
}

/** 把右侧内容滚到某个分类。instant 为 true 时不做滚动动画（打开设置页时恢复位置用）。 */
function openSettingsSection(key, instant = false) {
  const pane = $('settingsPane');
  const sec = settingsSections().find((el) => /** @type {HTMLElement} */ (el).dataset.key === key) || settingsSections()[0];
  if (!sec) return;
  if (instant) pane.style.scrollBehavior = 'auto';
  pane.scrollTop = Math.max(0, sec.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - 6);
  if (instant) pane.style.scrollBehavior = '';
  if (instant) settingsLockKey = /** @type {HTMLElement} */ (sec).dataset.key || '';
  markSettingsSection(/** @type {HTMLElement} */ (sec).dataset.key || '');
}

function markSettingsSection(key) {
  settingsLastKey = key;
  for (const btn of document.querySelectorAll('#settingsNav .settings-nav-item')) {
    btn.classList.toggle('on', /** @type {HTMLElement} */ (btn).dataset.key === key);
  }
}

// 滚动时高亮：取内容区顶部附近最后一个已经过的分类。
$('settingsPane').addEventListener('scroll', () => {
  if (settingsScrollTick) return;
  settingsScrollTick = true;
  requestAnimationFrame(() => {
    settingsScrollTick = false;
    if (settingsLockKey) return;
    const pane = $('settingsPane');
    const top = pane.getBoundingClientRect().top + 48;
    let current = '';
    for (const sec of settingsSections()) {
      if (/** @type {HTMLElement} */ (sec).classList.contains('hidden')) continue;
      if (/** @type {HTMLElement} */ (sec).getBoundingClientRect().top <= top) current = /** @type {HTMLElement} */ (sec).dataset.key || '';
    }
    // 已经滚到底时，高亮最后一个可见分类（内容不够长时它到不了顶上）
    if (pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 2) {
      const visible = settingsSections().filter((el) => !/** @type {HTMLElement} */ (el).classList.contains('hidden'));
      current = visible.length ? (/** @type {HTMLElement} */ (/** @type {HTMLElement} */ (visible[visible.length - 1])).dataset.key || '') : '';
    }
    if (current) markSettingsSection(current);
  });
});
// 用户自己滚动（滚轮、拖滚动条、键盘）后，恢复按位置高亮。
for (const ev of ['wheel', 'pointerdown']) $('settingsPane').addEventListener(ev, () => { settingsLockKey = ''; }, { passive: true });
$('settingsPane').addEventListener('keydown', (e) => { if (/^(Arrow|Page|Home|End|Space)/.test(e.key)) settingsLockKey = ''; });

/** 搜索：只留下标题或说明里含关键字的行；分类里一行都不剩就整张卡片隐藏。 */
function filterSettings(query) {
  const q = query.trim().toLowerCase();
  let shown = 0;
  for (const sec of settingsSections()) {
    let rows = 0;
    for (const row of sec.querySelectorAll('.set-row')) {
      const hit = !q || (row.textContent || '').toLowerCase().includes(q);
      // details 的 summary 行要连同整块一起显示或隐藏
      const target = row.tagName === 'SUMMARY' ? /** @type {HTMLElement} */ (row.parentElement) : row;
      target.classList.toggle('hidden', !hit);
      if (hit) rows++;
    }
    sec.classList.toggle('hidden', rows === 0);
    shown += rows;
    const btn = document.querySelector(`#settingsNav .settings-nav-item[data-key="${/** @type {HTMLElement} */ (sec).dataset.key}"]`);
    if (btn) btn.classList.toggle('hidden', rows === 0);
  }
  $('settingsEmpty').classList.toggle('hidden', shown > 0);
  $('settingsPane').scrollTop = 0;
}
$('settingsSearch').addEventListener('input', (e) => filterSettings(/** @type {HTMLInputElement} */ (e.target).value));

// 「打开目录」只在桌面版且有数据目录时显示；网页模式下隐藏。
if (bridge && typeof bridge.openDataDir === 'function' && typeof Store.dataDir === 'function' && Store.dataDir()) {
  $('openDataDirBtn').addEventListener('click', async () => {
    const ok = await bridge.openDataDir();
    if (!ok) toast('没能打开数据目录，可以按上面的路径手动找过去', true);
  });
} else {
  $('openDataDirBtn').classList.add('hidden');
}

function openSettings() {
  $('settingsSearch').value = '';
  filterSettings('');
  renderSettingsNav();
  renderSkins(); fetchSkins().then(renderSkins).catch(() => {});
  $('cookieInput').value = Store.getSetting('cookie');
  const dir = typeof Store.dataDir === 'function' ? Store.dataDir() : '';
  const logPath = bridge && typeof bridge.appLogPath === 'function' ? bridge.appLogPath() : '';
  $('dataPathText').textContent = dir
    ? `${dir}（library.json / credentials.json${logPath ? ` / ${logPath.replace(dir + '/', '')}` : ''}）`
    : '浏览器本地存储（网页模式，不写文件）';
  renderLoginBox();
  refreshLoginStatus();
  $('settingsModal').classList.remove('hidden');
}
$('settingsBtn').addEventListener('click', openSettings);
$('closeModalBtn').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
// 点卡片以外的遮罩区域关闭；点卡片内部不关闭。
$('settingsModal').addEventListener('click', (e) => { if (e.target === $('settingsModal')) $('settingsModal').classList.add('hidden'); });
$('saveCookieBtn').addEventListener('click', async () => {
  const normalized = normalizeCookie($('cookieInput').value);
  if (normalized === null) { toast('没找到 SESSDATA，请检查粘贴的内容', true); return; }
  if (!normalized) {
    Store.setSetting('cookie', '');
    Store.setSetting('loginUser', null);
    $('settingsModal').classList.add('hidden');
    toast('已清除 Cookie，恢复匿名请求');
    return;
  }
  $('saveCookieBtn').disabled = true;
  try {
    Store.setSetting('cookie', normalized);
    const r = await api('/api/login/status');
    if (r.isLogin) {
      Store.setSetting('loginUser', r.user);
      toast(`已登录：${r.user.uname || ''}`);
    } else {
      Store.setSetting('cookie', '');
      Store.setSetting('loginUser', null);
      toast('B 站没有识别这份 Cookie，请重新复制', true);
    }
  } catch (err) {
    toast('已保存，但暂时无法校验：' + err.message, true);
  } finally {
    $('saveCookieBtn').disabled = false;
  }
  renderLoginBox();
  $('settingsModal').classList.add('hidden');
});
$('qrStatus').addEventListener('click', () => {
  // 过期或出错时点状态文字即可刷新，不另加按钮。
  if ($('qrStage').classList.contains('stale')) startQrLogin();
});
$('closeQrBtn').addEventListener('click', closeQrLogin);
$('exportBtn').addEventListener('click', () => {
  const blob = new Blob([Store.exportData()], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `听潮备份-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast('数据已导出');
});
$('importBtn').addEventListener('click', () => $('importFile').click());

// 导入走「校验 → 确认 → 备份 → 应用」四步。直接覆盖太危险：选错文件就是一次不可逆的数据丢失。
const IMPORT_MAX_BYTES = 20 * 1024 * 1024;
let pendingImportText = '';

function summarizeImport(parsed) {
  const albums = Array.isArray(parsed.albums) ? parsed.albums : [];
  const tracks = albums.reduce((n, a) => n + (Array.isArray(a && a.tracks) ? a.tracks.length : 0), 0);
  const liked = Array.isArray(parsed.liked) ? parsed.liked.length : 0;
  const history = Array.isArray(parsed.history) ? parsed.history.length : 0;
  const playlists = Array.isArray(parsed.savedPlaylists) ? parsed.savedPlaylists.length : 0;
  return `这份备份里有：专辑 ${albums.length} 个（共 ${tracks} 首）、喜欢 ${liked} 条、历史 ${history} 条、收藏歌单 ${playlists} 个。`;
}

$('importFile').addEventListener('change', (e) => {
  const input = /** @type {HTMLInputElement} */ (e.target);
  const file = input.files && input.files[0];
  input.value = ''; // 清掉选择，同一个文件可以再选一次
  if (!file) return;
  if (file.size > IMPORT_MAX_BYTES) { toast('文件太大，不像是听潮的备份文件', true); return; }
  const reader = new FileReader();
  reader.onerror = () => toast('导入失败：读取文件出错', true);
  reader.onload = () => {
    const text = String(reader.result || '');
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { toast('导入失败：不是合法的 JSON 文件', true); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.albums)) {
      toast('导入失败：文件格式不正确（缺少专辑数据）', true);
      return;
    }
    pendingImportText = text;
    $('importSummary').textContent = summarizeImport(parsed);
    $('importBackupNote').textContent = Store.dataDir()
      ? '导入前会自动把当前数据备份到数据目录的 backups/（保留最近 3 份）。「覆盖导入」替换本机全部歌单、喜欢与历史；「合并导入」只并入新内容，设置与登录状态保持本机不变。'
      : '浏览器模式无法自动备份，建议先点「导出数据」留一份。「覆盖导入」替换本机全部数据；「合并导入」只并入新内容。';
    $('importModal').classList.remove('hidden');
  };
  reader.readAsText(file);
});

function applyImport(mode) {
  const text = pendingImportText;
  pendingImportText = '';
  $('importModal').classList.add('hidden');
  if (!text) return;
  Store.flushNow(); // 渲染层与主进程两层防抖都落盘，备份拿到的才是最新数据
  const backup = Store.backupNow();
  let result = null;
  try {
    result = Store.importData(text, mode);
  } catch (err) {
    toast('导入失败：' + err.message, true);
    return;
  }
  Store.flushNow(); // 导入结果立刻落盘，否则 600ms 后刷新会读到旧文件
  const dropped = result && result.dropped ? result.dropped : 0;
  const droppedNote = dropped ? `，已丢弃 ${dropped} 条格式不合法的条目` : '';
  toast(backup ? `导入成功${droppedNote}，已备份原数据，正在刷新` : `导入成功${droppedNote}，正在刷新`);
  setTimeout(() => location.reload(), 600);
}
$('cancelImportBtn').addEventListener('click', () => {
  pendingImportText = '';
  $('importModal').classList.add('hidden');
});
$('mergeImportBtn').addEventListener('click', () => applyImport('merge'));
$('replaceImportBtn').addEventListener('click', () => applyImport('replace'));

$('confirmCancelBtn').addEventListener('click', closeConfirm);
$('confirmOkBtn').addEventListener('click', () => {
  const fn = confirmAction;
  closeConfirm();
  if (typeof fn === 'function') fn();
});

$('clearHistoryBtn').addEventListener('click', () => {
  confirmDialog('清空历史', '「最近播放」的全部记录会被清空，无法撤销。喜欢与专辑不受影响。', () => {
    Store.clearHistory();
    renderList();
    toast('已清空播放历史');
  });
});

// ---------- 弹窗无障碍 ----------
// 6 个弹窗的开关调用散落在 20 多处，这里用 MutationObserver 集中接管焦点管理，
// 不必逐处改写。ESC 与 Tab 单独监听，与下面「弹窗打开时早退」的全局快捷键互不干扰。

const modalStack = [];
let modalReturnFocus = null;

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// offsetParent 为 null 的是不可见元素，让它们参与 Tab 循环会把焦点藏起来。
function focusableIn(modal) {
  const list = [...modal.querySelectorAll(FOCUSABLE)].filter((el) => /** @type {HTMLElement} */ (el).offsetParent !== null);
  // 带 data-autofocus 的优先：导入与确认弹窗的第一个按钮是危险操作，初始焦点应落在「取消」。
  const preferred = list.find((el) => el.hasAttribute('data-autofocus'));
  return preferred ? [preferred, ...list.filter((el) => el !== preferred)] : list;
}

function closeImportModal() {
  pendingImportText = '';
  $('importModal').classList.add('hidden');
}

// ESC 与遮罩点击都不能一律 add('hidden')：各弹窗有副作用要清理。
function closeTopModal(modal) {
  if (modal.id === 'qrModal') { closeQrLogin(); return; }      // 必须停轮询并作废 seq
  if (modal.id === 'confirmModal') { closeConfirm(); return; } // 必须丢掉待执行动作
  if (modal.id === 'importModal') { closeImportModal(); return; }
  modal.classList.add('hidden');
}

const modalObserver = new MutationObserver((records) => {
  for (const r of records) {
    const el = /** @type {HTMLElement} */ (r.target);
    if (!el.classList.contains('modal')) continue;
    const open = !el.classList.contains('hidden');
    const at = modalStack.indexOf(el);
    if (open && at === -1) {
      if (!modalStack.length) modalReturnFocus = document.activeElement;
      modalStack.push(el);
      const first = focusableIn(el)[0];
      if (first) /** @type {HTMLElement} */ (first).focus();
    } else if (!open && at !== -1) {
      modalStack.splice(at, 1);
      if (!modalStack.length && modalReturnFocus) {
        if (typeof /** @type {any} */ (modalReturnFocus).focus === 'function') {
          /** @type {any} */ (modalReturnFocus).focus();
        }
        modalReturnFocus = null;
      }
    }
  }
});
document.querySelectorAll('.modal').forEach((m) => modalObserver.observe(m, { attributes: true, attributeFilter: ['class'] }));

document.addEventListener('keydown', (e) => {
  const top = modalStack[modalStack.length - 1];
  if (!top) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeTopModal(top);
    return;
  }
  if (e.key !== 'Tab') return;
  const list = focusableIn(top);
  if (!list.length) return;
  const first = /** @type {HTMLElement} */ (list[0]);
  const last = /** @type {HTMLElement} */ (list[list.length - 1]);
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
});

document.querySelectorAll('.modal').forEach((modal) => {
  modal.addEventListener('click', (e) => {
    if (e.target !== modal) return;
    closeTopModal(/** @type {HTMLElement} */ (modal));
  });
});

document.addEventListener('keydown', (e) => {
  const active = document.activeElement;
  const tag = active && active.tagName;
  // 焦点在可交互控件上时把按键交给控件：早先只排除输入类，空格的 preventDefault()
  // 会吞掉按钮自身的激活（实测 clicks=0），导致任何聚焦的按钮都无法用空格触发。
  if (tag && ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A', 'SUMMARY'].includes(tag)) return;
  if (active && /** @type {HTMLElement} */ (active).isContentEditable) return;
  // 弹窗打开时不响应全局快捷键，否则空格会同时暂停播放和滚动弹窗
  if (document.querySelector('.modal:not(.hidden)')) return;
  if (e.code === 'Space') { e.preventDefault(); playPause(); }
  if (e.code === 'ArrowRight' && audio.duration) audio.currentTime += 5;
  if (e.code === 'ArrowLeft' && audio.duration) audio.currentTime -= 5;
});

if (isElectron && bridge) {
  $('winClose').addEventListener('click', () => bridge.close());
  $('winMin').addEventListener('click', () => bridge.minimize());
}

// ---------- 初始化 ----------

$('quality').value = Store.getSetting('quality') || 'auto';
$('setQuality').value = $('quality').value;
$('setLoop').value = ['list', 'single', 'none'].includes(state.loop) ? state.loop : 'list';
$('feedOrder').value = Store.getSetting('feedOrder') || 'foryou';
applyLoop();
applyShuffle();
applyRate();
$('resumeToggle').checked = Store.getSetting('resume') !== false;
$('loudnessToggle').checked = Store.getSetting('normalizeLoudness') === true;
if (window.Loudness) window.Loudness.setEnabled(Store.getSetting('normalizeLoudness') === true);
const vol = Store.getSetting('volume');
audio.volume = typeof vol === 'number' ? vol : 0.8;
$('volume').value = Math.round(audio.volume * 100);
renderSubNav();

// 退出前把防抖窗口内的位置与数据送出去：pagehide 覆盖真正常见的退出路径，
// visibilitychange 兜住「窗口被隐藏后系统回收」这一路。
window.addEventListener('pagehide', () => { captureResume(true); Store.flushNow(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { captureResume(true); Store.flushNow(); }
});

(async () => {
  await fetchSkins().catch(() => {}); // 先定皮肤再画首页，避免启动时先闪一下默认配色
  await applySkin(Store.getSetting('skin'));
  resetFeed();
  await initCategories();
  $('feedTitle').textContent = currentCategory().name;
  breadcrumb(`发现 · ${currentCategory().name}`);
  reportTray(); // 启动完成后给托盘进程推一份初始状态
  await loadFeed(true);
  ensureFilled();
  loadPlaylists();
})();
