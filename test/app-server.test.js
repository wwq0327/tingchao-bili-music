// 内嵌服务的离线路由：静态文件、Host 校验、/api/categories、/api/for-you 的方法与入参校验。
// 只打本机回环，不碰 B 站：冷启动分支与 4xx 分支都不会触发上游请求。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createAppServer } = require(path.join(__dirname, '../dist/lib/app-server.js'));

const PUBLIC_DIR = path.join(__dirname, '../public');

let server;
let base;

test.before(async () => {
  server = createAppServer({ publicDir: PUBLIC_DIR });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('首页返回 HTML 且带 CSP', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('<title>'), '应是页面而不是 JSON');
  assert.ok(html.includes('Content-Security-Policy'), 'CSP 不能丢');
  assert.ok(!html.includes('unsafe-inline'), 'CSP 已收紧，不含 unsafe-inline');
});

test('不存在的静态文件返回 404', async () => {
  const res = await fetch(`${base}/nope-not-here.txt`);
  assert.equal(res.status, 404);
});

test('非法 Host 被拒（防 DNS rebinding）', async () => {
  // fetch 禁止设置 Host 头，必须用原始 http 请求
  const http = require('node:http');
  const port = server.address().port;
  const { status, body } = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/api/categories', method: 'GET',
      headers: { Host: 'evil.example.com' },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
  assert.equal(JSON.parse(body).code, 'BAD_REQUEST');
});

test('/api/categories 返回 14 个分类', async () => {
  const res = await fetch(`${base}/api/categories`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.items.length, 14);
  assert.ok(body.items.every((c) => c.id && c.name && c.keyword === undefined), '不向前端泄露搜索关键词');
});

test('/api/for-you 只接受 POST', async () => {
  const res = await fetch(`${base}/api/for-you`);
  assert.equal(res.status, 405);
});

test('/api/for-you 拒绝非法 JSON', async () => {
  const res = await fetch(`${base}/api/for-you`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: 'not json at all',
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, 'BAD_REQUEST');
});

test('/api/for-you 冷启动返回空结果（不打上游）', async () => {
  const res = await fetch(`${base}/api/for-you`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stats: [], disliked: [], savedPlaylists: [] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.cold, true);
  assert.deepEqual(body.tracks, []);
  assert.deepEqual(body.playlists, { items: [], compilations: [] });
  assert.equal(body.profile.cold, true);
});

test('/api/for-you 对畸形信号也安全', async () => {
  const res = await fetch(`${base}/api/for-you`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stats: [{ bvid: 'x', playCount: 9 }], disliked: ['y'], savedPlaylists: [{ seedBvid: 'z' }] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.cold, true);
});

test('/api/season 校验 bvid 格式', async () => {
  const bad = await fetch(`${base}/api/season?bvid=not-a-bvid`);
  assert.equal(bad.status, 400);
  const missing = await fetch(`${base}/api/season`);
  assert.equal(missing.status, 400);
});

test('/api/track 校验 bvid 与 cid 格式', async () => {
  assert.equal((await fetch(`${base}/api/track?bvid=bad`)).status, 400);
  assert.equal((await fetch(`${base}/api/track?bvid=BV1BDk2YCEHF&cid=abc`)).status, 400);
});

test('/api/logout 只接受 POST', async () => {
  assert.equal((await fetch(`${base}/api/logout`)).status, 405);
});

test('静态目录越界被拒', async () => {
  // 用原始请求避免 fetch 预先规范化路径
  const http = require('node:http');
  const status = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: '/../package.json',
      method: 'GET',
      headers: { Host: `127.0.0.1:${server.address().port}` },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.ok(status === 403 || status === 404, `越界路径不应返回 200，实际 ${status}`);
});
