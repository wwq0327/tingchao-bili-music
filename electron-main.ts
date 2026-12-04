// Electron 主进程：窗口、托盘、IPC、内嵌服务生命周期。

import path from 'node:path';
import fs from 'node:fs';
import { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, screen, dialog, shell } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';
import { createAppServer } from './lib/app-server';
import { createStorage } from './lib/store-file';
import { PUBLIC_DIR, launchStatusFile } from './lib/paths';
import * as appLog from './lib/app-log';
import { loadWindowState, saveWindowState, type WindowState } from './lib/window-state';

// Linux 强制走 XWayland（X11 后端）。原生 Wayland 下 setPosition() 被合成器忽略、
// right-click 事件不派发、focus() 无法抢前台，导致托盘弹窗定位失效、右键无反应、
// 双击不切前台。XWayland 兼容 X11 的窗口管理 API，三问题一并解决。
// 仅 Linux 生效：macOS / Windows 没有 Ozone/Wayland，加了也没有意义。
// 此 switch 必须在 app.whenReady() 之前调用；启动器也传了同名参数双保险。
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform-hint', 'x11');
}

// 应用名与数据目录必须在 ready 之前定死。
// 启动器用 `electron <入口文件>` 启动，没有 package.json 上下文时 app.getName() 会退化成
// Electron，userData 落到通用的 Electron 目录；一旦后续改名或换启动方式，数据目录跟着漂移。
app.setName('tingchao-bili-music');
// Linux dock / 启动器按窗口的 WM_CLASS 认应用：setName 之后 Electron 写入的
// WM_CLASS 就是 "tingchao-bili-music"，Unity / GNOME 拿它去匹配同名 .desktop
// （tingchao-bili-music.desktop）。所以图标能不能显示，取决于
// scripts/install-desktop.sh 有没有把入口装进 ~/.local/share/applications，
// 以及入口里的 StartupWMClass 是否与之相同。Electron 33 没有 setDesktopName。
try {
  app.setPath('userData', path.join(app.getPath('appData'), 'tingchao-bili-music'));
} catch (err) {
  appLog.logError('main:userData', err);
}

// 打包后项目根在 app.asar 里，是只读的：device.json（设备指纹）和
// launch-status.json（启动自检）都不能再往那里写。这里把可写目录指给 userData，
// lib/paths 在首次访问时才读这个变量，所以放在 import 之后设置也来得及。
process.env.TINGCHAO_DATA_DIR = app.getPath('userData');

// 文件存储：library.json（业务数据）+ credentials.json（登录凭证），与页面地址解耦
const storage = createStorage({ dir: app.getPath('userData') });

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;        // 托盘创建失败时保持 null，整体降级回 V4 行为
let trayState: Partial<TrayState> = {}; // 主页面上报的最新播放状态缓存，只存内存
let isQuitting = false;
let serverPort = 0;
let suppressClickUntil = 0;   // 右键后的一小段时间内忽略 click（宿主可能补发一次）
let menuRefreshTimer: NodeJS.Timeout | null = null;  // 播放状态变化时重建原生菜单的防抖
let lastMenuSignature = '';

// 最终交互模型（V7，放弃自绘卡片控制台）：
//   左键单击  → 直接显示/前置完整主界面（不弹任何菜单，不需要图标坐标）
//   右键单击  → 系统原生菜单：Linux 由桌面环境的 dbusmenu 绘制，macOS/Windows 由 Electron 绘制
//   双击      → 宿主只发 click，两次都落到 openMainFromTray()，幂等，不会再弹迷你界面
// Linux 下三条让「左键也弹原生菜单」的路都实测不通：ItemIsMenu 恒 false（左键是 Activate）、
// tray.popUpContextMenu() 是空操作、Menu.popup() 需要 BaseWindow 且落位不贴图标。

function startEmbeddedServer(): Promise<number> {
  const server = createAppServer({
    publicDir: PUBLIC_DIR,
    envCookie: process.env.BILI_COOKIE || '',
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') resolve(address.port);
      else reject(new Error('内嵌服务未能取得端口'));
    });
  });
}

function writeStatus(payload: unknown): void {
  try {
    fs.writeFileSync(launchStatusFile(), JSON.stringify(payload, null, 2));
  } catch { /* 状态文件只是自检用，写失败不影响启动 */ }
}

// ---------- 主窗口 ----------

// nativeImage.createFromPath 走的是 Chromium 的文件读取层，不认识 asar 包内路径：
// 打包后它不会报错，只会返回空图，窗口图标和托盘图标一起消失。
// 统一自己读字节再 createFromBuffer，开发态和打包态行为一致。
function loadPng(file: string): Electron.NativeImage {
  try {
    const image = nativeImage.createFromBuffer(fs.readFileSync(file));
    if (!image.isEmpty()) return image;
  } catch { /* 文件缺失或损坏都退到空图，由调用方决定降级 */ }
  return nativeImage.createEmpty();
}

function createMainWindow(): void {
  // 图标以 NativeImage 形式传入（字符串路径在部分平台会被忽略）。
  // 注意：XWayland 下 Electron 33 并不会把它写进窗口的 _NET_WM_ICON（实测为空），
  // Linux dock / alt-tab 实际取的是同名 .desktop 里的 Icon；
  // 这个参数主要对 Windows 的窗口图标和任务栏生效。
  const iconImage = loadPng(path.join(PUBLIC_DIR, 'icons', 'app-256.png'));
  const icon = iconImage.isEmpty() ? undefined : iconImage;

  const MIN_WIDTH = 980;
  const MIN_HEIGHT = 660;
  // 记住用户摆好的位置与尺寸。读不到或读坏了 loadWindowState 会退回默认值。
  const saved = loadWindowState(
    app.getPath('userData'),
    { width: 1280, height: 840, maximized: false },
    { minWidth: MIN_WIDTH, minHeight: MIN_HEIGHT },
  );

  mainWindow = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    ...(saved.x !== undefined && saved.y !== undefined ? { x: saved.x, y: saved.y } : {}),
    title: '听潮 · B 站音乐',
    icon,
    backgroundColor: '#f5f7fa',
    webPreferences: {
      // 页面不需要 Node：窗口控制走 preload 暴露的 window.tingchao，其余全是同源 HTTP。
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      // 隐藏到托盘后窗口不渲染，这里关掉节流，保证 timeupdate 与播放不被系统暂停
      backgroundThrottling: false,
    },
  });
  // 渲染进程只该和内嵌服务通信。
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.loadURL(`http://127.0.0.1:${serverPort}/`);
  // macOS 的菜单栏是全局的，隐藏会把应用菜单一起拿掉；Windows/Linux 才需要隐藏窗口菜单栏
  if (process.platform !== 'darwin') mainWindow.setMenuBarVisibility(false);
  // 没有记住的位置时才居中，避免由窗口管理器随意落位
  if (saved.x === undefined || saved.y === undefined) mainWindow.center();
  if (saved.maximized) mainWindow.maximize();

  // 位置尺寸变化防抖写盘。最大化时必须存 getNormalBounds()，否则恢复时会把满屏尺寸
  // 当成普通尺寸，窗口就再也回不到用户调的大小了。
  let stateTimer: NodeJS.Timeout | null = null;
  const persistWindowState = (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const b = mainWindow.getNormalBounds();
    const next: WindowState = {
      x: b.x, y: b.y, width: b.width, height: b.height,
      maximized: mainWindow.isMaximized(),
    };
    saveWindowState(app.getPath('userData'), next);
  };
  const scheduleWindowState = (): void => {
    if (stateTimer) clearTimeout(stateTimer);
    stateTimer = setTimeout(persistWindowState, 400);
  };
  mainWindow.on('resize', scheduleWindowState);
  mainWindow.on('move', scheduleWindowState);
  mainWindow.on('maximize', scheduleWindowState);
  mainWindow.on('unmaximize', scheduleWindowState);
  // 退出前把防抖窗口里的最后一次改动落盘
  app.on('before-quit', persistWindowState);

  mainWindow.webContents.on('did-finish-load', () => {
    writeStatus({ ok: true, port: serverPort, title: mainWindow?.getTitle(), time: new Date().toISOString() });
    console.log(`窗口加载完成：http://127.0.0.1:${serverPort}/`);
  });
  mainWindow.webContents.on('did-fail-load', (event, code, desc) => {
    writeStatus({ ok: false, code, desc, time: new Date().toISOString() });
    appLog.logError('main:window-load', `加载失败 code=${code} desc=${desc}`);
  });

  // 托盘可用时点关闭 = 隐藏；托盘不可用时保持默认（关闭即退出）
  mainWindow.on('close', (event) => {
    if (tray && !isQuitting) {
      event.preventDefault();
      hideToTray();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  ensureWindowVisible();
  mainWindow.show();
  mainWindow.focus();
}

// 主窗口位置兜底：双击托盘时窗口由窗口管理器放置，若它落在屏幕外、
// 或整块被任务栏/其他显示器切走，用户会看到「窗口凭空出现在别处」。
// 这里只做拉回与钳制，不强制每次居中 —— 用户手动摆好的位置要保留。
function ensureWindowVisible(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const b = mainWindow.getBounds();
  const area = b.width * b.height;
  const onScreen = screen.getAllDisplays().some((d) => {
    const wa = d.workArea;
    const iw = Math.max(0, Math.min(b.x + b.width, wa.x + wa.width) - Math.max(b.x, wa.x));
    const ih = Math.max(0, Math.min(b.y + b.height, wa.y + wa.height) - Math.max(b.y, wa.y));
    return iw * ih > area * 0.35;   // 至少三成可见才算「在屏幕上」
  });
  if (onScreen) return;

  const wa = screen.getPrimaryDisplay().workArea;
  const w = Math.min(b.width, wa.width - 40);
  const h = Math.min(b.height, wa.height - 40);
  mainWindow.setBounds({
    x: Math.round(wa.x + (wa.width - w) / 2),
    y: Math.round(wa.y + (wa.height - h) / 2),
    width: w,
    height: h,
  });
}

function hideToTray(): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
}

// ---------- 托盘 ----------

function buildTrayImage(): Electron.NativeImage | null {
  const dir = path.join(PUBLIC_DIR, 'icons');
  const img = loadPng(path.join(dir, 'tray-22.png'));
  if (img.isEmpty()) return null;
  try {
    const hq = loadPng(path.join(dir, 'tray-22@2x.png'));
    if (!hq.isEmpty()) img.addRepresentation({ scaleFactor: 2, buffer: hq.toPNG() });
  } catch { /* 高清版缺失不影响常规 DPI */ }
  // macOS 菜单栏图标按模板渲染（随浅色/深色模式反色），彩色图标在深色栏里会糊成一团
  if (process.platform === 'darwin' && typeof img.setTemplateImage === 'function') {
    img.setTemplateImage(true);
  }
  return img;
}

// ---------- 托盘原生菜单 ----------

// 菜单由主进程自己构建，命令直接转发到主页面，不需要渲染进程授权白名单。
function menuRun(type: string, value?: unknown): () => void {
  return () => {
    logTrayEvent('native-menu', { type, value: value === undefined ? null : value });
    // 会打开/切换到主界面的动作，先确保窗口可见，否则用户看不到效果
    if (type === 'openView' || type === 'settings' || type === 'todo') openMainFromTray();
    forwardToPage(value === undefined ? { type } : { type, value });
  };
}

function clampVolume(v: number): number {
  return Math.min(1, Math.max(0, v / 100));
}

// 卡片控制台的全部功能搬进原生菜单。文案随播放状态动态变化
// （Linux 下 dbusmenu 支持重建 setContextMenu，WorkBuddy 的托盘菜单即实例）。
function buildContextMenu(): Electron.Menu {
  const s = trayState || {};
  const playing = Boolean(s.playing);
  const muted = Boolean(s.muted);
  const vol = Math.round(Math.min(1, Math.max(0, Number(s.volume) || 0)) * 100);
  const loopLabels: Record<string, string> = { list: '列表循环', single: '单曲循环', none: '不循环' };
  const loopLabel = loopLabels[String(s.loop)] || '列表循环';
  const sleepLabel = s.sleepTimer === 'track' ? '播完当前这首' : Number(s.sleepTimer) > 0 ? `${Number(s.sleepTimer)} 分钟` : '关';
  const title = [s.title, s.author].filter(Boolean).join(' - ').slice(0, 60);

  const template: MenuItemConstructorOptions[] = [
    { label: '显示主界面', click: () => { logTrayEvent('native-menu', { type: 'openMain' }); openMainFromTray(); } },
    { type: 'separator' },
    { label: playing ? '暂停' : '播放', click: menuRun('playPause') },
    { label: '上一首', click: menuRun('prev') },
    { label: '下一首', click: menuRun('next') },
    { type: 'separator' },
    { label: `循环：${loopLabel}`, click: menuRun('loop') },
    { label: s.shuffle ? '随机播放：开' : '随机播放：关', click: menuRun('shuffle') },
    {
      label: `定时关闭：${sleepLabel}`,
      submenu: [
        { label: '15 分钟', click: menuRun('sleepTimer', 15) },
        { label: '30 分钟', click: menuRun('sleepTimer', 30) },
        { label: '60 分钟', click: menuRun('sleepTimer', 60) },
        { label: '播完当前这首', click: menuRun('sleepTimer', 'track') },
        { type: 'separator' },
        { label: '取消', click: menuRun('sleepTimer', 0) },
      ],
    },
    { label: muted ? '取消静音' : '静音', click: menuRun('mute') },
    {
      label: `音量：${vol}%`,
      submenu: [
        { label: '增大 10%', click: menuRun('volume', clampVolume(vol + 10)) },
        { label: '减小 10%', click: menuRun('volume', clampVolume(vol - 10)) },
      ],
    },
    { type: 'separator' },
    { label: title ? `正在播放：${title}` : '未在播放', enabled: false },
    { type: 'separator' },
    { label: '我的喜欢', click: menuRun('openView', 'liked') },
    { label: '发现', click: menuRun('openView', 'discover') },
    { label: '设置', click: menuRun('settings') },
    { type: 'separator' },
    { label: '退出听潮', click: () => { logTrayEvent('native-menu', { type: 'quit' }); quitFromTray(); } },
  ];
  return Menu.buildFromTemplate(template);
}

// 只有影响菜单文案的字段变化才重建；播放进度每秒上报不会触发。
function menuSignature(s: Partial<TrayState>): string {
  return [s.playing, s.muted, s.loop, Boolean(s.shuffle), Math.round((Number(s.volume) || 0) * 100), s.title, s.author, s.sleepTimer].join('|');
}

function refreshContextMenu(force?: boolean): void {
  if (!tray) return;
  const sig = menuSignature(trayState || {});
  if (!force && sig === lastMenuSignature) return;
  lastMenuSignature = sig;
  if (menuRefreshTimer) clearTimeout(menuRefreshTimer);
  const apply = () => {
    menuRefreshTimer = null;
    if (tray) tray.setContextMenu(buildContextMenu());
  };
  if (force) apply();
  else menuRefreshTimer = setTimeout(apply, 150);
}

function createTray(): boolean {
  const img = buildTrayImage();
  if (!img) return false;
  tray = new Tray(img);
  tray.setToolTip('听潮 · B 站音乐（左键主界面 / 右键菜单）');
  // setContextMenu() 把菜单导出为 dbusmenu，由桌面环境绘制并定位，位置精确贴托盘图标。
  // 实测 ItemIsMenu=false：左键仍是 Activate → click，右键才由宿主弹菜单。
  refreshContextMenu(true);

  // 左键：立即显示完整主界面。不做延迟、不做双击判定——宿主常把双击合并成
  // 单个 Activate 或让两下间隔远超系统双击速度，任何自判都会退化成「菜单弹两次、
  // 主界面不出现」。两次 click 都落到同一个幂等动作，双击自然也就是打开主界面。
  tray.on('click', () => {
    if (Date.now() < suppressClickUntil) {
      logTrayEvent('click', { suppressed: true });
      return;
    }
    logTrayEvent('click', { action: 'openMain' });
    openMainFromTray();
  });

  // 平台确实派发 double-click 时（XWayland 下偶发）走同一条，幂等无副作用。
  tray.on('double-click', () => {
    logTrayEvent('double-click', { action: 'openMain' });
    openMainFromTray();
  });

  // Linux 上该事件通常不派发（官方标注仅 macOS / Windows），右键菜单由宿主负责。
  // 万一派发，屏蔽随后补发的 click，避免右键又拉出主界面。
  // macOS / Windows 不屏蔽：右键菜单由 Electron 直接弹出，之后正常的左键不能被吞掉。
  tray.on('right-click', () => {
    logTrayEvent('right-click');
    if (process.platform === 'linux') suppressClickUntil = Date.now() + 600;
  });
  return true;
}

// 显示/前置完整主界面。主窗口已可见时也前置——XWayland 下窗口可能在后台没有焦点。
function openMainFromTray(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    logTrayEvent('open-main', { visible: mainWindow.isVisible(), action: 'focus' });
    if (mainWindow.isMinimized()) mainWindow.restore();
    ensureWindowVisible();
    mainWindow.show();
    mainWindow.focus();
    logOpenMainResult();
    return;
  }
  logTrayEvent('open-main', { visible: false, action: 'create' });
  showWindow();
  logOpenMainResult();
}

// show()/focus() 在 XWayland + GNOME 下可能被焦点窃取防护拒绝，窗口映射出来了
// 却留在后台，用户只看到 alwaysOnTop 的迷你控制台。异步回读一次留痕，便于
// 区分「判定没命中」和「窗口显示了但没前置」。
function logOpenMainResult(): void {
  setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    logTrayEvent('open-main-after', {
      visible: mainWindow.isVisible(),
      focused: typeof mainWindow.isFocused === 'function' ? mainWindow.isFocused() : null,
      minimized: mainWindow.isMinimized(),
    });
  }, 120);
}

// ---------- 托盘事件日志 ----------

// Linux 各桌面环境派发的托盘事件差别很大（有的只有 click，有的连 right-click 都不发），
// 出问题时要能凭日志判断是「事件没来」还是「来了但没用对」。
function logTrayEvent(type: string, extra?: unknown): void {
  try {
    const dir = path.join(storage.dir, 'logs');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'tray-events.log');
    try {
      if (fs.statSync(file).size > 128 * 1024) fs.truncateSync(file, 0);
    } catch { /* 首次写入 */ }
    fs.appendFileSync(file, `${new Date().toISOString()} ${type} ${JSON.stringify(extra || {})}\n`, { mode: 0o600 });
  } catch { /* 诊断日志失败不能影响交互 */ }
}

// ---------- 状态与命令转发 ----------

function sanitizeState(payload: unknown): TrayState {
  const s: Record<string, any> = (payload && typeof payload === 'object') ? payload as Record<string, any> : {};
  const str = (v: unknown, max = 120): string => (typeof v === 'string' ? v.slice(0, max) : '');
  const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  return {
    title: str(s.title),
    author: str(s.author),
    currentTime: Math.max(0, num(s.currentTime)),
    duration: Math.max(0, num(s.duration)),
    playing: Boolean(s.playing),
    volume: Math.min(1, Math.max(0, num(s.volume, 0.8))),
    muted: Boolean(s.muted),
    quality: ['auto', 'standard', 'low'].includes(s.quality) ? s.quality : 'auto',
    loop: ['list', 'single', 'none'].includes(s.loop) ? s.loop : 'list',
    shuffle: Boolean(s.shuffle),
    sleepTimer: s.sleepTimer === 'track' ? 'track' : Math.max(0, Math.floor(num(s.sleepTimer))),
    queueLength: Math.max(0, Math.floor(num(s.queueLength))),
    bg: typeof s.bg === 'string' && /^#[0-9a-fA-F]{6}$/.test(s.bg) ? s.bg : undefined,
    view: str(s.view, 20),
  };
}

function forwardToPage(cmd: TrayCommand): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('tray:command', cmd);
}

function quitFromTray(): void {
  if (isQuitting) return;
  isQuitting = true;
  // 先让主页面停播再退出；随后的窗口销毁本身也会终止音频，这里是尽力而为
  try { forwardToPage({ type: 'stop' }); } catch { /* 退出路径不因转发失败中断 */ }
  if (tray) { tray.destroy(); tray = null; }
  app.quit();
}

// ---------- 启动 ----------

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());

  app.whenReady().then(async () => {
    // 启动失败必须让用户看见：内嵌服务起不来时既没有窗口也没有托盘，
    // 不兜底的话进程会静静挂在后台，像什么都没发生。
    try {
      serverPort = await startEmbeddedServer();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      writeStatus({ ok: false, stage: 'server', error: message, time: new Date().toISOString() });
      appLog.logError('main:server', err);
      dialog.showErrorBox(
        '听潮无法启动',
        `内嵌服务没能启动：${message}\n\n请确认本机回环地址 127.0.0.1 可用后重新打开。`,
      );
      app.quit();
      return;
    }

    let trayReady = false;
    try {
      trayReady = createTray();
    } catch (err) {
      appLog.logError('main:tray', err);
    }
    if (!trayReady) tray = null;

    try {
      createMainWindow();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      writeStatus({ ok: false, stage: 'window', error: message, time: new Date().toISOString() });
      appLog.logError('main:window', err);
      dialog.showErrorBox('听潮无法启动', `主窗口创建失败：${message}`);
      app.quit();
      return;
    }

    app.on('activate', () => showWindow());
  }).catch((err: unknown) => {
    // 兜住 whenReady 链上任何意料之外的抛出，避免变成静默的 unhandled rejection。
    const message = err instanceof Error ? err.message : String(err);
    writeStatus({ ok: false, stage: 'startup', error: message, time: new Date().toISOString() });
    appLog.logError('main:startup', err);
    try { dialog.showErrorBox('听潮无法启动', `启动过程出现异常：${message}`); } catch { /* 弹不出来也只能退出 */ }
    app.quit();
  });

  ipcMain.on('window-minimize', () => {
    if (mainWindow) mainWindow.minimize();
  });
  ipcMain.on('window-close', () => {
    if (!mainWindow) return;
    if (tray) hideToTray();
    else mainWindow.close();
  });

  // ---------- 用户数据（文件存储） ----------
  // 同步读取：store.js 在模块顶层就要拿到数据，异步化会牵动整个前端调用链。
  // 主进程侧文件已在启动阶段读入，这里直接返回内存对象，不会阻塞磁盘。
  ipcMain.on('store:load', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) { event.returnValue = null; return; }
    try {
      event.returnValue = storage.load();
    } catch (err) {
      appLog.logError('store:load', err);
      event.returnValue = null;
    }
  });

  ipcMain.on('store:save', (event, payload) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    storage.scheduleSave(payload as StoreDb);
  });

  ipcMain.on('store:path', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) { event.returnValue = ''; return; }
    event.returnValue = storage.dir;
  });

  // 设置页「打开目录」：路径由主进程决定，渲染进程不能传路径进来。
  ipcMain.handle('data-dir:open', async (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return false;
    try { return (await shell.openPath(storage.dir)) === ''; } catch { return false; }
  });

  // 导入数据前的安全网：主进程先把自己的防抖写盘，再复制一份 library.json 到 backups/。
  ipcMain.on('store:backup', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) { event.returnValue = ''; return; }
    try {
      event.returnValue = storage.backup();
    } catch (err) {
      appLog.logError('store:backup', err);
      event.returnValue = '';
    }
  });

  // 导入后立刻落盘：渲染层刷新页面前调用，避免读到还在防抖窗口里的旧文件。
  ipcMain.on('store:flush', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) { event.returnValue = false; return; }
    try {
      event.returnValue = storage.flush();
    } catch (err) {
      appLog.logError('store:flush', err);
      event.returnValue = false;
    }
  });

  // 设置页「数据位置」要展示日志路径，用户反馈问题时可以直接去看 logs/app.log。
  ipcMain.on('app-log:path', (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) { event.returnValue = ''; return; }
    event.returnValue = appLog.appLogPath();
  });

  ipcMain.on('tray:state', (event, payload) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    trayState = sanitizeState(payload);
    // 窗口底色跟随皮肤：否则启动和调整窗口大小时会露出默认的灰白底
    if (trayState.bg && mainWindow && !mainWindow.isDestroyed()) mainWindow.setBackgroundColor(trayState.bg);
    // 影响文案的字段变化时才重建 dbusmenu；播放进度每秒上报不会触发。
    refreshContextMenu();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    // 防抖窗口内的最后一次改动必须落盘
    storage.flush();
    if (menuRefreshTimer) clearTimeout(menuRefreshTimer);
    if (tray) { tray.destroy(); tray = null; }
  });

  app.on('window-all-closed', () => {
    // 托盘常驻；托盘不可用时保持 V4 行为（关闭即退出）
    if (!tray) app.quit();
  });
}
