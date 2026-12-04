// lib/bili.ts 的纯函数：时长解析、图片地址、默认封面、cookieTag、音质档位、错误分类、拼盘判定。
// 不打网络。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const bili = require(path.join(__dirname, '../dist/lib/bili.js'));

test('parseDuration 认得数字、秒字符串与 mm:ss', () => {
  assert.equal(bili.parseDuration(120), 120);
  assert.equal(bili.parseDuration('3600'), 3600);
  assert.equal(bili.parseDuration('214:39'), 214 * 60 + 39, 'UP 主投稿的 length 是这种字符串');
  assert.equal(bili.parseDuration('1:02:03'), 3723);
  assert.equal(bili.parseDuration(''), 0);
  assert.equal(bili.parseDuration(null), 0);
  assert.equal(bili.parseDuration('abc'), 0);
  assert.equal(bili.parseDuration('1:x'), 0);
});

test('normalizePic 补协议并升 https', () => {
  assert.equal(bili.normalizePic('//i0.hdslb.com/a.jpg'), 'https://i0.hdslb.com/a.jpg');
  assert.equal(bili.normalizePic('http://i0.hdslb.com/a.jpg'), 'https://i0.hdslb.com/a.jpg');
  assert.equal(bili.normalizePic('https://i0.hdslb.com/a.jpg'), 'https://i0.hdslb.com/a.jpg');
  assert.equal(bili.normalizePic(undefined), '');
});

test('coverOf 避开 B 站官方占位图', () => {
  const fallback = 'https://i0.hdslb.com/real.jpg';
  assert.equal(bili.coverOf('https://i0.hdslb.com/season.jpg', fallback), 'https://i0.hdslb.com/season.jpg');
  assert.equal(bili.coverOf('https://i0.hdslb.com/viedeo_material_default.png', fallback), fallback);
  assert.equal(bili.coverOf('', fallback), fallback);
  assert.equal(bili.isDefaultCover('https://x/viedeo_material_default.png'), true);
  assert.equal(bili.isDefaultCover('https://x/real.png'), false);
});

test('cookieTag 区分登录与匿名，且不泄露凭证', () => {
  assert.equal(bili.cookieTag(''), 'anon');
  assert.equal(bili.cookieTag(null), 'anon');
  const tag = bili.cookieTag('SESSDATA=secret');
  assert.match(tag, /^[0-9a-f]{8}$/);
  assert.ok(!tag.includes('secret'));
  assert.notEqual(tag, bili.cookieTag('SESSDATA=other'));
});

test('pickAudio 按档位选择并正确降级', () => {
  const stream = (id, bandwidth) => ({ id, baseUrl: `https://x/${id}`, backupUrl: [], bandwidth, mimeType: 'audio/mp4' });
  const info = { dash: { audio: [stream(30216, 66000), stream(30280, 192000), stream(30232, 63000)] } };

  const auto = bili.pickAudio(info, 'auto');
  assert.equal(auto.id, 30280, 'auto 取最高可用');
  const standard = bili.pickAudio(info, 'standard');
  assert.equal(standard.id, 30280);
  const low = bili.pickAudio(info, 'low');
  assert.equal(low.id, 30216, 'low 固定 30216');

  // 固定档缺失时退到相邻档：standard 退最高，low 退最低
  const only = { dash: { audio: [stream(30216, 66000)] } };
  assert.equal(bili.pickAudio(only, 'standard').id, 30216);
  assert.equal(bili.pickAudio(only, 'low').id, 30216);
  assert.equal(bili.pickAudio({ dash: { audio: [] } }, 'auto'), null);
  assert.equal(bili.pickAudio(null, 'auto'), null);
});

test('最高可用按实测 bandwidth 择优：30280 缺失时跳过码率更低的 30232', () => {
  const tiers = bili.QUALITY_TIERS.map((t) => t.id);
  assert.ok(tiers.includes(30232), '档位表里保留它，用于展示');
  const stream = (id, bandwidth) => ({ id, baseUrl: `https://x/${id}`, bandwidth });
  // 30232 的 rank(2) 高于 30216(1)，但实测码率更低（63k < 66k）。
  const info = { dash: { audio: [stream(30216, 66000), stream(30232, 63000)] } };

  assert.equal(bili.pickAudio(info, 'auto').id, 30216, 'auto 取码率更高的 30216');
  assert.equal(bili.pickAudio(info, 'standard').id, 30216, 'standard 固定 30280 缺失时同样退到码率最高的');
  assert.equal(bili.pickAudio(info, 'low').id, 30216, 'low 固定 30216');

  // bandwidth 相同或缺失时才按 rank 定先后
  const tied = { dash: { audio: [stream(30216, 0), stream(30232, 0), stream(30280, 0)] } };
  assert.equal(bili.pickAudio(tied, 'auto').id, 30280);

  // 排序只影响选哪条，不改「可用档位」的展示顺序
  const full = { dash: { audio: [stream(30232, 63000), stream(30280, 192000), stream(30216, 66000)] } };
  assert.deepEqual(bili.pickAudio(full, 'auto').available.map((q) => q.id), [30280, 30232, 30216]);
});

test('classifyCode 把业务码翻译成 skip / retry', () => {
  assert.deepEqual(bili.classifyCode(-412), { code: 'RATE_LIMITED', kind: 'retry' });
  assert.deepEqual(bili.classifyCode(-352), { code: 'RATE_LIMITED', kind: 'retry' });
  assert.deepEqual(bili.classifyCode(-404), { code: 'VIDEO_GONE', kind: 'skip' });
  assert.deepEqual(bili.classifyCode(62002), { code: 'VIDEO_GONE', kind: 'skip' });
  assert.deepEqual(bili.classifyCode(-403), { code: 'VIDEO_PAYWALL', kind: 'skip' });
  assert.deepEqual(bili.classifyCode(-400), { code: 'VIDEO_UNAVAILABLE', kind: 'skip' });
  // 拿不准的一律 retry，不能误判成 skip
  assert.deepEqual(bili.classifyCode(-999), { code: 'UPSTREAM', kind: 'retry' });
});

test('isCompilation 门槛是时长，标题只在需要时参与', () => {
  const info = { duration: 3600, title: '随便什么标题', pages: [] };
  assert.equal(bili.isCompilation(info), true);
  assert.equal(bili.isCompilation(info, { requireTitle: true }), false, '标题不像歌单 → 不算');
  assert.equal(bili.isCompilation({ duration: 3600, title: '100首合集' }, { requireTitle: true }), true);
  assert.equal(bili.isCompilation({ duration: 600, title: '合集' }), false, '不够 30 分钟');
  assert.equal(bili.isCompilation(null), false);
});

test('stripHtml 去标签并还原实体', () => {
  assert.equal(bili.stripHtml('<em>周杰伦</em> &amp; 合作'), '周杰伦 & 合作');
  assert.equal(bili.stripHtml('&quot;引用&quot;'), '"引用"');
  assert.equal(bili.stripHtml('&#39;x&#39;'), "'x'");
  assert.equal(bili.stripHtml(null), '');
});

test('BVID_RE 是 bvid 格式的唯一来源', () => {
  assert.ok(bili.BVID_RE.test('BV1BDk2YCEHF'));
  assert.ok(!bili.BVID_RE.test('BV1BDk2YCEH'), '少一位');
  assert.ok(!bili.BVID_RE.test('bv1BDk2YCEHF'), '小写前缀');
  assert.ok(!bili.BVID_RE.test('BV1BDk2YCEH-'), '多余字符');
});
