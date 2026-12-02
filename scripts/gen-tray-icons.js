'use strict';

// 一次性工具：用项目内 Electron 离屏渲染导出托盘 PNG。
// 运行：node_modules/electron/dist/electron scripts/gen-tray-icons.js --no-sandbox --disable-gpu
// 托盘位图是单独重绘的简化版（潮线 + 三竖条，线宽加粗、间距拉开），不是主图等比缩小。

const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow } = require('electron');

const OUT_DIR = path.join(__dirname, '..', 'public', 'icons');
const SIZES = [16, 22, 32];

// 按目标像素尺寸参数化绘制简化托盘图标。
function traySvg(S) {
  const f = (n) => Number(n).toFixed(2);
  const stroke = S * 0.13;          // 潮线线宽：小尺寸下加粗
  const waveY = S * 0.68;           // 潮线基线
  const barW = S * 0.15;            // 竖条宽
  const gap = S * 0.13;             // 竖条间距：拉开
  const barBottom = S * 0.56;       // 竖条底
  const heights = [S * 0.27, S * 0.40, S * 0.22];
  const opacities = [0.9, 1, 0.9];
  const x0 = S / 2 - 1.5 * barW - gap;
  const bars = heights.map((h, i) => {
    const x = x0 + i * (barW + gap);
    return `<rect x="${f(x)}" y="${f(barBottom - h)}" width="${f(barW)}" height="${f(h)}" rx="${f(barW / 2)}" fill="#ffffff" opacity="${opacities[i]}"/>`;
  }).join('');
  // 潮线三段波浪，几何来自主图标 A 等比缩放
  const wave = `M ${f(0.14 * S)} ${f(waveY)}`
    + ` c ${f(0.078 * S)} ${f(-0.094 * S)} ${f(0.141 * S)} ${f(0.094 * S)} ${f(0.219 * S)} 0`
    + ` s ${f(0.141 * S)} ${f(0.094 * S)} ${f(0.219 * S)} 0`
    + ` s ${f(0.133 * S)} ${f(0.063 * S)} ${f(0.219 * S)} ${f(-0.023 * S)}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2f92d8"/><stop offset="1" stop-color="#174e8c"/></linearGradient></defs>
<rect width="${S}" height="${S}" rx="${f(S * 0.24)}" fill="url(#g)"/>
<path d="${wave}" fill="none" stroke="#ffffff" stroke-width="${f(stroke)}" stroke-linecap="round"/>
${bars}
</svg>`;
}

async function renderPng(svg, px) {
  // 连续创建/销毁离屏窗口会偶发 ERR_FAILED，渲染之间留出间隔
  await new Promise((r) => setTimeout(r, 250));
  const win = new BrowserWindow({
    width: px,
    height: px,
    show: false,
    frame: false,
    transparent: true,
    webPreferences: { offscreen: true },
  });
  // data: URL 偶发 ERR_FAILED，改走临时文件
  const tmpSvg = path.join(require('node:os').tmpdir(), `tc-tray-${px}.svg`);
  fs.writeFileSync(tmpSvg, svg);
  try {
    await win.loadFile(tmpSvg);
    // 离屏渲染需要手动触发重绘再等一帧，否则截到的是旧帧
    await new Promise((r) => setTimeout(r, 150));
    win.webContents.invalidate();
    await new Promise((r) => setTimeout(r, 100));
    const image = await win.webContents.capturePage();
    if (image.isEmpty()) throw new Error('截图为空');
    // 高 DPI 屏幕上 capturePage 可能返回 2 倍尺寸，统一缩放回目标大小
    const got = image.getSize();
    if (got.width !== px || got.height !== px) image.resize({ width: px, height: px });
    return image.toPNG();
  } finally {
    win.destroy();
  }
}

// 应用图标（窗口/任务栏）同样导出位图：Electron 的 nativeImage 对 SVG 支持有限，
// 部分 Linux 桌面会把 SVG 窗口图标直接画成空白。
async function exportAppIcon() {
  const svgPath = path.join(__dirname, '..', 'public', 'icon.svg');
  const svg = fs.readFileSync(svgPath, 'utf8')
    .replace(/width="128"\s+height="128"/, 'width="256" height="256"');
  const png = await renderPng(svg, 256);
  const file = path.join(OUT_DIR, 'app-256.png');
  fs.writeFileSync(file, png);
  console.log(`导出 ${file} (256x256)`);
}

// 渲染用窗口会被反复销毁，必须拦住 window-all-closed，否则第一个窗口销毁后应用就退出
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    for (const size of SIZES) {
      for (const [suffix, px] of [['', size], ['@2x', size * 2]]) {
        const png = await renderPng(traySvg(px), px);
        const file = path.join(OUT_DIR, `tray-${size}${suffix}.png`);
        fs.writeFileSync(file, png);
        console.log(`导出 ${file} (${px}x${px})`);
      }
    }
    await exportAppIcon();
    console.log('托盘图标导出完成');
    app.exit(0);
  } catch (err) {
    console.error(`导出失败：${err.message}`);
    app.exit(1);
  }
});
