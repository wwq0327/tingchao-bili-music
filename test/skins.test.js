// 皮肤包（lib/skins.ts）：清单校验、补充样式过滤、zip 读写、导入全流程。全部离线。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const zlib = require('node:zlib');

const skins = require(path.join(__dirname, '../dist/lib/skins.js'));

const good = (over = {}) => ({
  format: 'tingchao-skin', formatVersion: 1, id: 'my-skin', name: '我的皮肤', author: 'Walt', version: '1.0.0',
  tokens: { bg: '#f3ecdd', accent: '#b5432f', radius: '8px' }, ...over,
});
const errorsOf = (obj) => skins.validateManifest(obj).errors;

test('合法清单通过校验，并只保留声明的字段', () => {
  const c = skins.validateManifest({ ...good(), extra: 'ignored' });
  assert.equal(c.ok, true);
  assert.equal(c.manifest.id, 'my-skin');
  assert.equal(c.manifest.name, '我的皮肤');
  assert.deepEqual(c.manifest.tokens, { bg: '#f3ecdd', accent: '#b5432f', radius: '8px' });
  assert.equal('extra' in c.manifest, false);
  assert.equal(c.manifest.description, undefined);
  assert.equal(skins.validateManifest(good({ description: '一句话说明' })).manifest.description, '一句话说明');
  assert.match(errorsOf({ ...good(), description: 'x'.repeat(121) }).join('|'), /description/);
});

test('format、版本、id、名称不合规时逐项报错', () => {
  assert.match(errorsOf({ ...good(), format: 'x' }).join('|'), /format/);
  assert.match(errorsOf({ ...good(), formatVersion: 2 }).join('|'), /formatVersion/);
  assert.match(errorsOf({ ...good(), id: 'Bad_ID' }).join('|'), /id/);
  assert.match(errorsOf({ ...good(), id: 'default' }).join('|'), /default/);
  assert.match(errorsOf({ ...good(), id: '../etc' }).join('|'), /id/);
  assert.match(errorsOf({ ...good(), name: '' }).join('|'), /name/);
  assert.match(errorsOf({ ...good(), version: 'latest!' }).join('|'), /version/);
  assert.match(errorsOf({ ...good(), minAppVersion: 'two point zero' }).join('|'), /minAppVersion/);
});

test('tokens 里的未知变量、类型错误、空对象都会被拒绝', () => {
  assert.match(errorsOf({ ...good(), tokens: { bgg: '#000000' } }).join('|'), /tokens\.bgg/);
  assert.match(errorsOf({ ...good(), tokens: { bg: 'red' } }).join('|'), /tokens\.bg/);
  assert.match(errorsOf({ ...good(), tokens: { bg: 'url(javascript:alert(1))' } }).join('|'), /tokens\.bg/);
  assert.match(errorsOf({ ...good(), tokens: {} }).join('|'), /至少/);
  assert.match(errorsOf({ ...good(), tokens: [] }).join('|'), /tokens/);
  assert.match(errorsOf({ ...good(), tokens: { radius: '12px; color: red' } }).join('|'), /tokens\.radius/);
});

test('各类变量的取值范围', () => {
  const ok = (tokens) => assert.equal(errorsOf({ ...good(), tokens }).length, 0, JSON.stringify(tokens));
  const bad = (tokens) => assert.ok(errorsOf({ ...good(), tokens }).length > 0, JSON.stringify(tokens));
  ok({ 'accent-gradient': 'linear-gradient(135deg, #c0503a, #b5432f 60%, #963626)' });
  bad({ 'accent-gradient': 'linear-gradient(135deg, var(--accent), #963626)' });
  ok({ overlay: 'rgba(0, 0, 0, .6)' });
  bad({ overlay: 'rgba(0,0,0,.6) url(a.png)' });
  ok({ bg: '#F3ECDD', panel: '#abc' });
  ok({ 'shadow-md': '0 6px 20px rgba(0,0,0,.4)' });
  bad({ 'shadow-md': '0 0 url(a.png)' });
  ok({ radius: '0px' });
  bad({ radius: '100px' });
  bad({ radius: '12em' });
});

test('版本比较按数字段进行', () => {
  assert.ok(skins.compareVersions('2.3.0', '2.3.0') === 0);
  assert.ok(skins.compareVersions('2.3.0', '2.10.0') < 0);
  assert.ok(skins.compareVersions('2.3.1', '2.3') > 0);
  assert.ok(skins.compareVersions('2.3.0-beta', '2.3.0') === 0, '非数字段按 0 处理');
});

test('补充样式：外部引用、导入、脚本类写法整体拒绝', () => {
  assert.equal(skins.sanitizeStyleCss(':root[data-skin="a"] { color-scheme: dark; }').error, null);
  for (const css of ['@import url(x.css);', 'a { background: url(https://x/y.png) }', 'a { width: expression(alert(1)) }',
    'a { behavior: url(x) }', 'a { background-image: url(data:image/png;base64,AAAA) }', 'a::after { content: "<script>" }', '@namespace svg url(x);']) {
    assert.notEqual(skins.sanitizeStyleCss(css).error, null, css);
  }
  assert.match(skins.sanitizeStyleCss('a { color: red }'.padEnd(20 * 1024 + 10, ' ')).error, /KB/);
});

test('zip 打包后再解包，内容一致；用系统 zip 工具的压缩包也能解', () => {
  const files = { 'my-skin/skin.json': Buffer.from('{"a":1}'), 'my-skin/style.css': Buffer.from('a { color: red }'.repeat(200)) };
  const zip = skins.buildZip(files);
  const back = skins.readZip(zip);
  assert.equal(back.error, null);
  assert.equal(back.files['my-skin/skin.json'].toString(), '{"a":1}');
  assert.equal(back.files['my-skin/style.css'].length, files['my-skin/style.css'].length);

  // 用 deflate 压缩的同一个文件，验证解压分支
  const body = zlib.deflateRawSync(Buffer.from('deflate 内容'));
  const stored = skins.buildZip({ 'a.txt': body });
  const method = 8;
  const patched = Buffer.from(stored);
  // 把本地头与中央目录里的压缩方式改成 deflate，大小字段改成压缩后的大小
  const lh = 0, cd = zipLocalCentralOffset(patched);
  patched.writeUInt16LE(method, lh + 8); patched.writeUInt16LE(method, cd + 10);
  const plain = Buffer.from('deflate 内容');
  patched.writeUInt32LE(body.length, lh + 18); patched.writeUInt32LE(plain.length, lh + 22);
  const crc = skins.crc32(plain);
  patched.writeUInt32LE(crc, lh + 14); patched.writeUInt32LE(crc, cd + 16);
  patched.writeUInt32LE(body.length, cd + 20); patched.writeUInt32LE(plain.length, cd + 24);
  const r = skins.readZip(patched);
  assert.equal(r.error, null);
  assert.equal(r.files['a.txt'].toString(), 'deflate 内容');

  // 内容被改坏时校验失败
  const broken = Buffer.from(zip);
  broken[broken.indexOf('{"a":1}') + 2] = 0x20;
  assert.match(skins.readZip(broken).error, /校验/);
});

function zipLocalCentralOffset(buf) {
  const eocd = buf.length - 22;
  assert.equal(buf.readUInt32LE(eocd), 0x06054b50);
  return buf.readUInt32LE(eocd + 16);
}

test('zip 里的路径穿越、绝对路径会被拒绝', () => {
  const r = skins.readZip(skins.buildZip({ '../etc/passwd': Buffer.from('x') }));
  assert.match(r.error, /路径/);
  const r2 = skins.readZip(skins.buildZip({ '/etc/passwd': Buffer.from('x') }));
  assert.match(r2.error, /路径/);
  const r3 = skins.readZip(Buffer.from('not a zip'));
  assert.match(r3.error, /zip/);
});

test('导入：完整的皮肤包（含补充样式与预览图）解析成功', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  const zip = skins.buildZip({
    'my-skin/skin.json': Buffer.from(JSON.stringify(good())),
    'my-skin/style.css': Buffer.from(':root[data-skin="my-skin"] { color-scheme: dark; }'),
    'my-skin/preview.png': png,
  });
  const r = skins.importSkinArchive(zip, '2.2.0');
  assert.deepEqual(r.errors, []);
  assert.equal(r.skin.manifest.name, '我的皮肤');
  assert.match(r.skin.style, /color-scheme/);
  assert.equal(r.skin.preview.length, png.length);

  // 文件直接放在根目录（没有顶层文件夹）也可以
  const flat = skins.buildZip({ 'skin.json': Buffer.from(JSON.stringify(good())) });
  assert.equal(skins.importSkinArchive(flat, '2.2.0').skin.manifest.id, 'my-skin');
});

test('导入：缺清单、坏 JSON、非法清单、多余文件、坏预览图都报出原因', () => {
  const one = (files) => skins.importSkinArchive(skins.buildZip(files), '2.2.0');
  assert.match(one({ 'a/readme.txt': Buffer.from('x') }).errors.join('|'), /skin\.json/);
  assert.match(one({ 'skin.json': Buffer.from('{bad') }).errors.join('|'), /JSON/);
  const bad = one({ 'skin.json': Buffer.from(JSON.stringify(good({ tokens: { bgg: '#000000' } }))) });
  assert.equal(bad.skin, null);
  assert.match(bad.errors.join('|'), /tokens\.bgg/);
  assert.match(one({ 'skin.json': Buffer.from(JSON.stringify(good())), 'a.exe': Buffer.from('x') }).errors.join('|'), /a\.exe/);
  const badPng = one({ 'skin.json': Buffer.from(JSON.stringify(good())), 'preview.png': Buffer.from('not png') });
  assert.match(badPng.errors.join('|'), /PNG/);
  const badCss = one({ 'skin.json': Buffer.from(JSON.stringify(good())), 'style.css': Buffer.from('@import x;') });
  assert.match(badCss.errors.join('|'), /@import/);
});

test('导入：体积与数量上限', () => {
  const big = Buffer.alloc(2 * 1024 * 1024 + 1);
  assert.match(skins.importSkinArchive(big, '2.2.0').errors.join('|'), /MB/);
  const many = {};
  for (let i = 0; i < 21; i++) many[`f${i}.txt`] = Buffer.from('x');
  assert.match(skins.readZip(skins.buildZip(many)).error, /文件/);
  const bigOne = {};
  bigOne['skin.json'] = Buffer.alloc(5 * 1024 * 1024 + 1);
  assert.match(skins.importSkinArchive(skins.buildZip(bigOne), '2.2.0').errors.join('|'), /MB/);
});

test('导入：皮肤要求的最低版本高于当前版本时拒绝', () => {
  const zip = skins.buildZip({ 'skin.json': Buffer.from(JSON.stringify(good({ minAppVersion: '9.0.0' }))) });
  assert.match(skins.importSkinArchive(zip, '2.2.0').errors.join('|'), /9\.0\.0/);
  assert.equal(skins.importSkinArchive(zip, '9.0.0').skin.manifest.id, 'my-skin');
});

test('主题样式只做变量赋值，并挂在皮肤标记下', () => {
  const css = skins.themeCss(skins.validateManifest(good()).manifest);
  assert.equal(css, ':root[data-skin="my-skin"] {\n  --bg: #f3ecdd;\n  --accent: #b5432f;\n  --radius: 8px;\n}\n');
});

test('三款内置皮肤的清单都能通过校验', () => {
  const dir = path.join(__dirname, '../public/skins');
  for (const id of ['xuanzhi', 'yehang', 'qingci']) {
    const c = skins.validateManifest(JSON.parse(fs.readFileSync(path.join(dir, id, 'skin.json'), 'utf8')));
    assert.equal(c.ok, true, `${id}: ${c.errors.join('|')}`);
    assert.equal(c.manifest.id, id);
    assert.ok(fs.statSync(path.join(dir, id, 'preview.png')).size < 1024 * 1024);
  }
  assert.equal(skins.sanitizeStyleCss(fs.readFileSync(path.join(dir, 'yehang/style.css'), 'utf8')).error, null);
});
