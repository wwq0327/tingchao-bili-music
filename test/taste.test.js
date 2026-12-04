// 推荐算法（lib/taste.ts）的纯逻辑：输入清洗、画像、打分排序、歌单分桶。
// 只测不需要打网络的部分；recommend() 的冷启动分支也是离线的。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const taste = require(path.join(__dirname, '../dist/lib/taste.js'));

const bvid = (n) => 'BV' + String(n).padStart(10, 'a').slice(-10);
const NOW = 1_800_000_000_000;

function stat(n, over = {}) {
  return {
    bvid: bvid(n),
    mid: String(100 + (n % 3)),
    author: `up${n % 3}`,
    title: `华语流行 合集 ${n}`,
    duration: 200 + n,
    playCount: 2,
    listenSec: 120,
    finishCount: 1,
    skipCount: 0,
    manualCount: 1,
    liked: false,
    inAlbum: false,
    lastPlayedAt: NOW - n * 3600000,
    ...over,
  };
}

function warmSignals(count = 10) {
  return { stats: Array.from({ length: count }, (_, i) => stat(i)), disliked: [], savedPlaylists: [] };
}

function cand(n, over = {}) {
  return {
    bvid: bvid(n),
    title: `候选 ${n}`,
    author: `up${n % 3}`,
    mid: String(100 + (n % 3)),
    pic: '',
    duration: 200,
    views: 1000,
    seasonId: 0,
    source: 'related',
    seedBvid: '',
    seedStrong: false,
    rcmdReason: '',
    ...over,
  };
}

test('TUNING 集中所有可调参数', () => {
  assert.equal(typeof taste.TUNING, 'object');
  for (const key of ['coldMinEffective', 'listenFloorSec', 'wUp', 'wKeyword', 'heatCap', 'dupAuthorPenalty', 'minEpCount', 'compilationLimit']) {
    assert.equal(typeof taste.TUNING[key], 'number', `TUNING.${key} 应是数字`);
  }
  assert.equal(taste.TUNING.compilationLimit, 2, '拼盘上限 2 个');
});

test('parseSignals 丢弃畸形 bvid、夹紧数值、截断文本', () => {
  const s = taste.parseSignals({
    stats: [
      { bvid: 'not-a-bvid', playCount: 99, listenSec: 999 },
      { bvid: bvid(1), playCount: -5, listenSec: 'abc', skipCount: 1e12, title: 'x'.repeat(500), mid: 'abc123' },
      null,
    ],
    disliked: [bvid(2), 'bad'],
    savedPlaylists: [{ seedBvid: bvid(3), author: 'a', title: 't' }, { seedBvid: 'nope' }],
  });
  assert.equal(s.stats.length, 1, '畸形 bvid 与 null 被丢弃');
  assert.equal(s.stats[0].playCount, 0, '负数夹到 0');
  assert.equal(s.stats[0].listenSec, 0, '非数字夹到 0');
  assert.ok(s.stats[0].skipCount <= 1e6, '超大数值被夹紧');
  assert.equal(s.stats[0].title.length, 160, '标题截断');
  assert.equal(s.stats[0].mid, '123', 'mid 只留数字');
  assert.deepEqual(s.disliked, [bvid(2)]);
  assert.equal(s.savedPlaylists.length, 1);
});

test('parseSignals 容忍完全畸形的输入', () => {
  for (const bad of [null, undefined, 'x', 42, [], { stats: 'nope' }]) {
    const s = taste.parseSignals(bad);
    assert.deepEqual(s, { stats: [], disliked: [], savedPlaylists: [] });
  }
});

test('冷启动：有效行为不足 8 条', () => {
  assert.equal(taste.buildProfile(taste.parseSignals({ stats: [] }), NOW).cold, true);
  assert.equal(taste.buildProfile(taste.parseSignals({ stats: Array.from({ length: 7 }, (_, i) => stat(i)) }), NOW).cold, true);
  // 播过但没听进去（listenSec < 30）不算有效行为
  const shallow = Array.from({ length: 10 }, (_, i) => stat(i, { listenSec: 5 }));
  assert.equal(taste.buildProfile(taste.parseSignals({ stats: shallow }), NOW).cold, true);
  assert.equal(taste.buildProfile(taste.parseSignals(warmSignals(8)), NOW).cold, false);
});

test('画像聚合 UP 主、关键词、时长偏好与种子', () => {
  const profile = taste.buildProfile(taste.parseSignals(warmSignals(10)), NOW);
  assert.equal(profile.cold, false);
  assert.ok(profile.upTop.length > 0 && profile.upTop.length <= taste.TUNING.upTop);
  assert.ok(profile.upTop[0].score >= profile.upTop[profile.upTop.length - 1].score, '按得分降序');
  assert.ok(profile.keywords.some((k) => k === '华语' || k === '合集'), '命中风格词表');
  assert.ok(profile.durationPref > 0, '时长偏好非 0');
  assert.ok(profile.seedBvids.length >= 1 && profile.seedBvids.length <= taste.TUNING.seedMax);
  assert.match(profile.fingerprint, /^[0-9a-f]{8}$/);
  assert.equal(profile.heard.length, 10);
});

test('喜欢与专辑把种子顶到前面，并标记为强种子', () => {
  const stats = Array.from({ length: 9 }, (_, i) => stat(i));
  stats.push(stat(50, { liked: true, playCount: 1, listenSec: 60 }));
  const profile = taste.buildProfile(taste.parseSignals({ stats, disliked: [], savedPlaylists: [] }), NOW);
  assert.equal(profile.seedBvids[0], bvid(50), '喜欢的那条排第一');
  assert.ok(profile.strongSeeds.includes(bvid(50)));
});

test('收藏歌单也能当种子', () => {
  const profile = taste.buildProfile(taste.parseSignals({
    stats: Array.from({ length: 8 }, (_, i) => stat(i)),
    disliked: [],
    savedPlaylists: [{ seedBvid: bvid(99), author: 'x', title: '收藏的合集' }],
  }), NOW);
  assert.ok(profile.seedBvids.includes(bvid(99)));
  assert.equal(profile.seedTitles[bvid(99)], '收藏的合集');
});

test('打分：常听 UP 主优先、已听降权、负反馈过滤', () => {
  const signals = warmSignals(10);
  signals.disliked = [bvid(22)];
  const profile = taste.buildProfile(taste.parseSignals(signals), NOW);
  const top = profile.upTop[0];
  const ranked = taste.rankCandidates(profile, [
    cand(20, { mid: '999', author: '路人', views: 1e7 }),
    cand(21, { mid: top.mid, author: top.author, source: 'space', views: 10 }),
    cand(22, { mid: '888', author: '被拉黑' }),
    cand(0, { mid: '777', author: '已听' }),
  ], 10);
  assert.ok(!ranked.some((x) => x.bvid === bvid(22)), '负反馈不出现');
  assert.equal(ranked[0].bvid, bvid(21), '常听 UP 主排第一，热度再高也压不过');
  assert.match(ranked[0].reason, /你常听/);
  const heard = ranked.find((x) => x.bvid === bvid(0));
  assert.ok(heard, '已听的条目仍会返回（降权不屏蔽）');
  assert.ok(heard.score < ranked[0].score, '已听降权');
});

test('打分：同一 UP 主不连排', () => {
  const profile = taste.buildProfile(taste.parseSignals(warmSignals(10)), NOW);
  const dup = taste.rankCandidates(profile, [
    cand(30, { mid: '100', author: 'up0', source: 'space', views: 5000 }),
    cand(31, { mid: '100', author: 'up0', source: 'space', views: 5000 }),
    cand(32, { mid: '101', author: 'up1', source: 'space', views: 4000 }),
  ], 3);
  assert.notEqual(dup[0].mid, dup[1].mid, '前两条不应同 UP 主');
});

test('打分：limit 生效且分数递减', () => {
  const profile = taste.buildProfile(taste.parseSignals(warmSignals(10)), NOW);
  const ranked = taste.rankCandidates(profile, Array.from({ length: 30 }, (_, i) => cand(100 + i)), 5);
  assert.equal(ranked.length, 5);
  for (let i = 1; i < ranked.length; i += 1) {
    assert.ok(ranked[i - 1].score >= ranked[i].score, '按分数降序');
  }
});

test('歌单候选粗筛：season_id 或 长时长+标题', () => {
  assert.equal(taste.looksLikePlaylist(cand(1, { seasonId: 6601, duration: 100, title: '随便' })), true);
  assert.equal(taste.looksLikePlaylist(cand(2, { duration: 2000, title: '50首合集' })), true);
  assert.equal(taste.looksLikePlaylist(cand(3, { duration: 2000, title: '一个普通长视频' })), false);
  assert.equal(taste.looksLikePlaylist(cand(4, { duration: 200, title: '合集' })), false);
});

test('歌单分桶：合集与分 P 进 items，拼盘进 compilations，按标题去重', () => {
  const mk = (kind, title) => ({ kind, bvid: bvid(1), title, cover: '', author: '', epCount: 10, intro: '' });
  const split = taste.splitPlaylists([
    mk('season', 'A'), mk('pages', 'B'), mk('compilation', 'C'), null, mk('pages', 'B'),
  ]);
  assert.deepEqual(split.items.map((x) => x.title), ['A', 'B'], '重复标题只留一条');
  assert.deepEqual(split.compilations.map((x) => x.title), ['C']);
  assert.ok(split.items.every((x) => x.kind !== 'compilation'));
});

test('mapLimit 限制并发且保持顺序', async () => {
  let running = 0;
  let peak = 0;
  const out = await taste.mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 10));
    running -= 1;
    return n * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12]);
  assert.ok(peak <= 2, `并发峰值 ${peak} 不应超过 2`);
});

test('recommend 冷启动不发任何上游请求', async () => {
  const result = await taste.recommend({ stats: [] }, { cookie: '' });
  assert.equal(result.cold, true);
  assert.deepEqual(result.tracks, []);
  assert.deepEqual(result.playlists, { items: [], compilations: [] });
  assert.equal(result.profile.cold, true);
});

test('recommend 对畸形输入也安全', async () => {
  const result = await taste.recommend('garbage', {});
  assert.equal(result.cold, true);
  assert.deepEqual(result.tracks, []);
});

// 下面这个用例把上游换成内存桩：只验证候选池的取用规则，不打网络。
test('recommend 候选池：换一批排除已展示项、不重复打上游，不感兴趣即刻生效', async () => {
  const bili = require(path.join(__dirname, '../dist/lib/bili.js'));
  const orig = { getRelated: bili.getRelated, getSpaceVideos: bili.getSpaceVideos };
  let calls = 0;
  let round = 0;
  bili.getRelated = async () => {
    calls += 1;
    return Array.from({ length: 30 }, (_, i) => ({
      bvid: bvid(1000 + round * 100 + i), title: `候选 ${i}`, author: 'up1', mid: '100',
      pic: '', duration: 200, views: 100, seasonId: 0, rcmdReason: '',
    }));
  };
  bili.getSpaceVideos = async () => [];
  try {
    // 画像指纹只在这一个用例里出现，候选池不会和别的用例串用（缓存模块没有清空接口）。
    const signals = warmSignals();
    signals.stats = signals.stats.map((s) => ({ ...s, mid: '990001', author: 'pooltest' }));
    const first = await taste.recommend(signals, { limit: 10, now: NOW });
    assert.equal(first.tracks.length, 10);
    const upstream = calls;
    assert.ok(upstream > 0, '首次请求会打上游');

    // 换一批：同一画像复用候选池，不出现已展示过的，也不再打上游
    const shown = first.tracks.map((t) => t.bvid);
    const second = await taste.recommend(signals, { limit: 10, now: NOW, exclude: shown });
    assert.equal(second.tracks.length, 10);
    assert.ok(second.tracks.every((t) => !shown.includes(t.bvid)), '不重复已展示项');
    assert.equal(calls, upstream, '换一批不丢缓存、不重打上游');

    // 畸形与超量的 exclude 被丢弃，不影响结果
    const noisy = await taste.recommend(signals, { limit: 10, now: NOW, exclude: ['', 'x', ...shown] });
    assert.deepEqual(noisy.tracks.map((t) => t.bvid), second.tracks.map((t) => t.bvid));

    // 不感兴趣：池子已缓存，但取用时仍然过滤掉
    const hated = second.tracks[0].bvid;
    const third = await taste.recommend({ ...signals, disliked: [hated] }, { limit: 10, now: NOW, exclude: shown });
    assert.ok(third.tracks.every((t) => t.bvid !== hated), '不感兴趣的不再出现');
    assert.equal(calls, upstream);

    // 把整池都排除完：丢掉池子重新取一次，related 自带随机性，拿到新的一批
    round += 1;
    const all = [...shown, ...second.tracks.map((t) => t.bvid), ...(await taste.recommend(signals, { limit: 40, now: NOW })).tracks.map((t) => t.bvid)];
    const fourth = await taste.recommend(signals, { limit: 10, now: NOW, exclude: [...new Set(all)] });
    assert.equal(fourth.tracks.length, 10, '池子掏空后重新取');
    assert.ok(fourth.tracks.every((t) => !all.includes(t.bvid)));
    assert.ok(calls > upstream, '只有掏空时才重打上游');
  } finally {
    Object.assign(bili, orig);
  }
});
