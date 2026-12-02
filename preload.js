'use strict';

// @ts-check

// 渲染进程不开 nodeIntegration，只通过这里暴露两个窗口动作。
// 页面侧用 window.tingchao 是否存在来判断自己运行在 Electron 里。
const { contextBridge, ipcRenderer } = require('electron');

/** @type {TingchaoApi} */
const api = {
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
};

contextBridge.exposeInMainWorld('tingchao', api);
