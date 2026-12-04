// 从 public/icon.svg 生成三平台图标资源，输出到 build/（electron-builder 的 buildResources 目录）。
//
// 环境里没有 ImageMagick / librsvg / Pillow，所以直接用项目自带的 Electron 渲染：
// 隐藏窗口 + offscreen 光栅化，源文件是矢量，每个尺寸单独渲一次，小图标不会糊。
//
// 产出：
//   build/icon.png              1024×1024，Linux / 通用入口
//   build/icons/<size>x<size>.png   16–512，Linux 各桌面环境按需取图
//   build/icon.ico              Windows，内嵌 PNG 的 16/24/32/48/64/128/256
//   build/icon.icns             macOS，icp4…ic10 + @2x 变体
//
// 用法：npm run icons（等价于 electron scripts/make-icons.js）

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, nativeImage } = require('electron');

const ROOT = path.resolve(__dirname, '..');
const SVG_FILE = path.join(ROOT, 'public', 'icon.svg');
const OUT_DIR = path.join(ROOT, 'build');
const ICONS_DIR = path.join(OUT_DIR, 'icons');

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const LINUX_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
const ALL_SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024];

function html(svg, size) {
  // 透明背景：圆角以外的区域必须留透明，否则托盘/dock 会看到一块方块
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:transparent;overflow:hidden}
    svg{display:block;width:${size}px;height:${size}px}
  </style></head><body>${svg}</body></html>`;
}

async function renderSizes(svg) {
  const results = new Map();
  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: true, sandbox: false, backgroundThrottling: false },
  });

  for (const size of ALL_SIZES) {
    win.setContentSize(size, size);
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html(svg, size)));
    // 隐藏 + offscreen 时窗口不会自己重绘，必须手动 invalidate 才能拿到新帧
    win.webContents.invalidate();
    await new Promise((resolve) => setTimeout(resolve, 180));
    let image = await win.webContents.capturePage();
    const { width } = image.getSize();
    // 高 DPI 下 capturePage 返回物理像素，统一缩回逻辑尺寸
    if (width !== size) image = image.resize({ width: size, height: size, quality: 'best' });
    if (image.isEmpty()) throw new Error(`渲染 ${size}px 失败：截图为空`);
    results.set(size, image.toPNG());
    process.stdout.write(`  渲染 ${size}×${size}  ${(results.get(size).length / 1024).toFixed(1)} KB\n`);
  }

  win.destroy();
  return results;
}

// ICO：ICONDIR + 每张一张 ICONDIRENTRY，图像数据直接放 PNG（Vista 起支持，各尺寸通用）
function buildIco(pngs) {
  const entries = ICO_SIZES.map((size) => ({ size, png: pngs.get(size) }));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);              // reserved
  header.writeUInt16LE(1, 2);              // type: 1 = icon
  header.writeUInt16LE(entries.length, 4); // count

  let offset = 6 + 16 * entries.length;
  const dirs = entries.map(({ size, png }) => {
    const dir = Buffer.alloc(16);
    dir.writeUInt8(size >= 256 ? 0 : size, 0); // 256 记作 0
    dir.writeUInt8(size >= 256 ? 0 : size, 1);
    dir.writeUInt8(0, 2);                    // 调色板颜色数
    dir.writeUInt8(0, 3);                    // reserved
    dir.writeUInt16LE(1, 4);                 // color planes
    dir.writeUInt16LE(32, 6);                // bits per pixel
    dir.writeUInt32LE(png.length, 8);
    dir.writeUInt32LE(offset, 12);
    offset += png.length;
    return dir;
  });

  return Buffer.concat([header, ...dirs, ...entries.map((e) => e.png)]);
}

// ICNS：'icns' + 4 字节总长，后面每个块是 4 字节类型 + 4 字节块长 + PNG
const ICNS_TYPES = [
  ['icp4', 16], ['icp5', 32], ['icp6', 64],
  ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024],
  ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512],
];

function buildIcns(pngs) {
  const chunks = ICNS_TYPES.map(([type, size]) => {
    const png = pngs.get(size);
    const head = Buffer.alloc(8);
    head.write(type, 0, 4, 'ascii');
    head.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([head, png]);
  });
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 4, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

async function main() {
  const svg = fs.readFileSync(SVG_FILE, 'utf8');
  fs.mkdirSync(ICONS_DIR, { recursive: true });

  console.log('渲染图标：');
  const pngs = await renderSizes(svg);

  fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), pngs.get(1024));
  for (const size of LINUX_SIZES) {
    fs.writeFileSync(path.join(ICONS_DIR, `${size}x${size}.png`), pngs.get(size));
  }
  fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), buildIco(pngs));
  fs.writeFileSync(path.join(OUT_DIR, 'icon.icns'), buildIcns(pngs));

  const list = [
    'icon.png', 'icon.ico', 'icon.icns',
    ...LINUX_SIZES.map((s) => `icons/${s}x${s}.png`),
  ];
  console.log('\n产出：');
  for (const rel of list) {
    const full = path.join(OUT_DIR, rel);
    console.log(`  ${rel.padEnd(20)} ${(fs.statSync(full).size / 1024).toFixed(1)} KB`);
  }
  app.quit();
}

app.whenReady().then(main).catch((err) => {
  console.error('生成图标失败：', err);
  app.exit(1);
});
