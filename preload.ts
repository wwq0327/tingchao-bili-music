// 渲染进程不开 nodeIntegration，只通过这里暴露窗口动作与数据读写。
// 页面侧用 window.tingchao 是否存在来判断自己运行在 Electron 里。

import { contextBridge, ipcRenderer } from 'electron';

const api: TingchaoApi = {
  isElectron: true,
  minimize: () => ipcRenderer.send('window-minimize'),
  close: () => ipcRenderer.send('window-close'),
  // 托盘：主页面上报播放状态、接收系统原生托盘菜单命令
  updateTrayState: (state) => ipcRenderer.send('tray:state', state),
  onTrayCommand: (handler) => {
    ipcRenderer.on('tray:command', (_e, cmd) => handler(cmd));
  },
  // V6 用户数据：数据存 <userData>/library.json，不再依赖 localStorage 的 origin
  // 同步读取只在启动时执行一次，主进程已把文件读入内存
  storeLoad: () => ipcRenderer.sendSync('store:load'),
  storeSave: (db) => ipcRenderer.send('store:save', db),
  storePath: () => ipcRenderer.sendSync('store:path'),
  // 导入前调用：主进程先落盘再把 library.json 复制到 backups/，返回备份路径（失败为空串）
  storeBackup: () => ipcRenderer.sendSync('store:backup'),
  // 导入后调用：把主进程防抖里的改动立刻写盘，刷新页面才不会读到旧文件
  storeFlush: () => ipcRenderer.sendSync('store:flush'),
  // 设置页展示用：打包后没有终端，错误只落在 logs/app.log，用户反馈时要能自己找到
  appLogPath: () => ipcRenderer.sendSync('app-log:path'),
  openDataDir: () => ipcRenderer.invoke('data-dir:open'),
};

contextBridge.exposeInMainWorld('tingchao', api);
