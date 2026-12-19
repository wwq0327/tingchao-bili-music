# 听潮 · B 站音乐播放器

一个本地运行的桌面播放器：浏览 B 站音乐区内容，直接播放视频的独立音轨，管理喜欢、历史与歌单。Electron + 原生 JavaScript，主进程与服务层用 TypeScript 编写并编译到 `dist/`，前端不引入框架与打包器。

![发现页](docs/界面预览-发现.png)

> 非官方个人项目，与哔哩哔哩无关。仅用于个人本地点播，不下载或分发音轨，不绕过大会员与付费内容。

官网：<https://wwq0327.github.io/tingchao-bili-music/>

## 快速开始

环境要求：Node.js 18+、npm、Linux/macOS/Windows 桌面环境。三平台用同一套命令，无需改代码。Linux 托盘需要桌面环境提供 StatusNotifierItem / AppIndicator 支持（GNOME 需 `ubuntu-appindicators` 一类扩展）。

```bash
git clone https://github.com/wwq0327/tingchao-bili-music.git
cd tingchao-bili-music
npm install          # 安装 Electron 33.4.11 与 TypeScript；仓库不含二进制
npm start            # Windows / macOS / Linux 通用（首次启动会自动编译）
./start.sh           # 仅 Linux：等价于 npm start，供桌面入口使用
```

`npm start` 走 `scripts/start.js`：先检查 `dist/` 是否落后于 `.ts` 源码，需要时调用 `tsc` 增量编译；随后清除宿主注入的 `ELECTRON_RUN_AS_NODE` 与 HTTP 代理变量，避免页面空白；**仅 Linux** 追加 XWayland / `--no-sandbox` / GPU 兼容参数以保证托盘行为正常（原因见「托盘交互」），macOS/Windows 不加这些参数。`start.sh` 只是调用同一启动器的 Linux 薄封装。

国内网络如直连 npm 较慢，可换镜像：

```bash
npm install --registry=https://registry.npmmirror.com
```

其它运行方式：

```bash
npm run web        # 纯网页版，不带窗口外壳：http://127.0.0.1:3100
npm run verify     # 5 个真实视频样本，打印实测码率与可用音质档位
npm test           # 单元测试（node:test，不打网络）：缓存、存储、接口纯函数、推荐算法、数据层、离线路由
npm run build      # 强制重新编译 TypeScript 到 dist/
npm run typecheck  # 类型检查：Node 侧 strict + 前端 strictNullChecks，不产出文件
bash scripts/install-desktop.sh   # 生成 Linux 桌面入口（见下）
```

`web`、`verify` 与 `test` 会先按需编译，再运行 `dist/` 下的产物。CI（`.github/workflows/ci.yml`）在 push / PR 时跑 typecheck、build、`node --check` 与单元测试；需要真实上游的验证（音轨、登录态推荐、渲染层）不在 CI 里。

### 打包（electron-builder）

```bash
npm run icons        # 重新生成 build/ 下的应用图标（icns / ico / 各尺寸 png）
npm run pack         # 只打目录版，不出安装包，调试打包结果用
npm run dist         # 按当前平台出安装包，产物在 release/
npm run dist:linux   # AppImage + deb
npm run dist:win     # NSIS 安装包（x64）
npm run dist:mac     # dmg
```

打包配置在 `package.json` 的 `build` 段（appId `com.wwq0327.tingchao`，产物名 `tingchao-<版本>-<系统>-<架构>`）。`release/` 已被 git 忽略。代码签名、公证与自动更新尚未配置。

Linux 上更稳的做法是用脚本打包：`scripts/pack-linux.sh`（`dir` 只出目录，不带参数出 AppImage + deb）。它会跳过 electron-builder 下载 Electron 的那一步，改用 `node_modules/electron/dist` 或缓存 zip 解压出的本地副本，通过 `-c.electronDist` 指过去——网络受限时 `npm run pack` 会卡在 `downloaded label=electron progress=100%` 后不动。Windows 安装包需要在 Windows 上打（Linux 交叉打包需要 wine）。

打好的 deb 可以用 `scripts/install-user.sh` 装进用户目录（`~/.local/opt/tingchao-<版本>/`，加 `~/.local/bin/tingchao` 软链与桌面启动器），不需要 root；`sudo` 不可用的机器就用它。

### Linux 桌面入口（仅 Linux 需要）

macOS/Windows 直接 `npm start` 即可，不需要这一步。

**Linux 上不装这一步，dock / 启动器里会是 Electron 的默认齿轮图标。** 桌面环境按窗口 WM_CLASS（`tingchao-bili-music`）去找同名 `.desktop`，找不到就退回默认图标——窗口自身的 `icon` 参数在 XWayland 下不会写进 `_NET_WM_ICON`，指望不上。

仓库里的 `听潮.desktop` 是模板（`@PROJECT_DIR@`、`@ICON_PATH@` 占位，不含个人路径）。安装脚本会：

- 生成 `~/.local/share/applications/tingchao-bili-music.desktop`，写入 `Exec` 绝对路径与 `StartupWMClass`
- 把 `public/icons/app-256.png` 装到 `~/.local/share/icons/hicolor/512x512/apps/tingchao-bili-music.png`，`Icon=` 用主题名而不是绝对路径（dock 对主题图标的缓存更可靠）
- 刷新 desktop / icon 缓存并标记信任

```bash
bash scripts/install-desktop.sh
```

装完重新启动应用即可看到图标；若 dock 仍显示旧图标，注销重新登录一次。

## 功能

| 功能 | 说明 |
|---|---|
| 发现 | 14 个分类（风格 10 + 场景 4），信息流滚动到底自动加载；单曲可按「猜你喜欢 / 综合 / 最新 / 最多播放」排序；被风控时自动降级并显示横幅 |
| 个性化推荐 | 按本机播放统计（次数、听时长、完播、跳过）算出口味画像，从「听过的内容的相似推荐」与「常听 UP 主的投稿」取候选并打分；每张卡片显示推荐理由。行为数据不足时自动回落分类搜索并提示；个性化卡片可点「不感兴趣」，推荐位可「换一批」（已看过的不再出现） |
| 推荐歌单 | 优先用个性化候选，冷启动与兜底走分类关键词搜索；分真合集（N 集）、分 P 歌单（N 首）、单 P 拼盘（单独打「拼盘」标签，最多 2 个，排在后面） |
| 歌单详情 | 头图、曲目数、总时长、播放全部、收藏；分 P 按分 P 展开，单 P 拼盘用 UP 主分段当曲目 |
| 搜索 | 单曲 / 歌单，支持综合 / 最新 / 最多播放 / 最多收藏；粘贴 BV 号直接解析 |
| 直接播放 | 取视频独立音轨播放，播放条显示实测码率 |
| 收藏与喜欢 | 自定义歌单、收藏合集快照、我喜欢的、最近播放（最多 500 条） |
| 音质 | 最高可用 / 标准 / 节省流量，记住选择；「最高可用」按实测码率择优（30232 标称 132k，实测低于 30216） |
| 播放控制 | 上下曲、进度拖动（分段刻度）、音量、静音、列表/单曲/不循环、随机播放、定时关闭（15 / 30 / 60 分钟或播完当前这首）、快捷键、系统媒体键 |
| 播放队列 | 播放条上查看当前队列与来源；每一首可「下一首播放」或移除；可清空待播（保留正在播放的那首） |
| 倍速 | 0.75 / 1 / 1.25 / 1.5 / 1.75 / 2 六档，播放条一键切换，Shift+点击回原速，设置页可精确选择；只影响本地播放，不影响收听统计（按内容秒计） |
| 断点续播 | 记住每首的播放位置（按 bvid+cid，分 P 分开记），下次从上次位置继续并提示「从头听」；60 秒以内不记，进度过 90% 视为听完；退出前落盘 |
| 响度均衡 | 把偏小声的翻唱提上来、偏炸的混音压下去：逐曲增益归到 −20 dBFS（±6 dB）+ 轻度限幅；默认关闭，设置页可开 |
| 失败处理 | 已删除、充电专属、无音轨自动跳过并标记，连续 3 首不可用即停止；风控与网络问题原地提示 |
| 皮肤 | 设置里切换配色，内置宣纸、夜航（深色）、青瓷三款；皮肤包是 zip，只含颜色、圆角、阴影等外观配置，可导入、导出；切换不中断播放。制作方法见 [`docs/皮肤制作规范.md`](docs/皮肤制作规范.md) |
| 设置页 | 左栏是搜索框和分类（播放、外观、数据、账号），右栏每项一行：标题、说明、控件；内容过长时右栏自己滚动。音质与循环方式在这里改，和页面上的控件保持一致 |
| 数据备份 | 设置里导出 / 导入 JSON（schema v6，旧备份自动迁移），**导出不含登录凭证**，也不含导入的皮肤 |
| B 站登录 | 设置里扫码登录，手机 B 站 App 确认即可；也支持手填 `SESSDATA` |
| 托盘常驻 | 关闭窗口隐藏到托盘并保留播放；右键原生菜单遥控播放，可切换随机播放与定时关闭（见下） |

## 托盘交互

| 操作 | 结果 |
|---|---|
| 左键单击托盘 | 显示 / 前置**完整主界面** |
| 右键单击托盘 | 弹出系统原生菜单（17 项）：Linux 由桌面环境绘制并贴图标，macOS/Windows 由 Electron 弹出 |
| 双击托盘 | 仍是完整主界面，不会再出现迷你控制台 |
| 关闭窗口 | 隐藏到托盘，播放继续 |
| 退出 | 只能在右键菜单点「退出听潮」 |

右键菜单包含：显示主界面、播放/暂停、上一首/下一首、循环状态、随机播放开关、定时关闭（15 / 30 / 60 分钟、播完当前这首、取消）、静音、音量 ±10%、当前播放曲目（不可点）、我的喜欢、发现、设置、退出。菜单文案随播放状态动态更新。

采用全量原生菜单而非自绘悬浮卡片，是因为 Linux 的托盘协议不向应用提供图标矩形，自绘窗口无法精确定位；Electron 在 Linux 下也无法让左键弹出贴图标的原生菜单。详细实证与四轮排查过程见 `docs/变更说明-托盘交互修复-2026-12-02.md`。

## 数据与隐私

| 项 | 位置 / 规则 |
|---|---|
| 数据目录 | Linux：`~/.config/tingchao-bili-music/`；macOS：`~/Library/Application Support/tingchao-bili-music/`；Windows：`%APPDATA%\tingchao-bili-music\`（设置页「数据位置」显示实际路径） |
| 业务数据 | `library.json`：歌单、喜欢、历史、播放统计、负反馈、非敏感设置 |
| 登录凭证 | `credentials.json`：`SESSDATA` 与用户资料快照，独立成文件 |
| 文件权限 | 目录 `0700`、文件 `0600`；写入走临时文件 + `fsync` + 原子 `rename` |
| 凭证传输 | 只通过 `X-Bili-Cookie` 请求头给本地服务，不出现在 URL、日志、导出备份里 |
| 口味画像 | 只在本机内存里计算（`lib/taste.ts`），不落盘、不上传；导出文件含原始播放统计，不含任何画像结果 |
| 网页版 | 无 Electron 桥时退回 `localStorage`；桌面版首次启动会自动迁移当前 origin 的旧数据 |

早期版本把数据存在 `localStorage`，而内嵌服务端口每次启动随机、origin 随之变化，导致「每次启动都是空库」。V6 起改为文件存储，与页面地址解耦。

扫码登录走 B 站官方二维码接口，二维码由 `public/vendor/qrcode.js` 在前端本地生成，扫码链接不经过第三方。`poll` 外层 `code` 恒为 0，真实状态在 `data.code`（86101 未扫码 / 86090 待确认 / 86038 已过期），二维码有效期 180 秒。

## 项目结构

| 路径 | 职责 |
|---|---|
| `electron-main.ts` | 主进程：内嵌服务、窗口生命周期、托盘与原生菜单、存储 IPC、单实例锁 |
| `preload.ts` | 唯一的渲染进程桥，暴露最小化 `window.tingchao` API |
| `server.ts` | 纯网页版独立入口 |
| `lib/app-server.ts` | 路由、静态文件、搜索分页、音轨与图片代理（个性化推荐只做 HTTP 适配） |
| `lib/taste.ts` | **推荐算法唯一实现**：信号清洗、口味画像、打分排序、歌单三类判定；导出 `recommend()` 供其他程序直接调用，可调参数集中在顶部 `TUNING` |
| `lib/bili.ts` | B 站接口：WBI 签名、设备指纹、风控重试、音质档位、结构化错误、相关推荐与 UP 主投稿 |
| `lib/skins.ts` | 皮肤包：清单校验、补充样式过滤、zip 读写与导入，不依赖第三方库 |
| `lib/paths.ts` | 项目根解析：源码态与 `dist/` 产物态都能定位 `public/`、`device.json` |
| `lib/categories.ts` / `cache.ts` / `cover-cache.ts` / `login.ts` / `store-file.ts` | 分类关键词、进程内 TTL 缓存、封面磁盘缓存、扫码登录、文件存储 |
| `public/` | 页面、样式、播放器逻辑、数据层、图标、vendored 二维码库（保持原生 JS + JSDoc）；`public/skins/` 是内置皮肤 |
| `examples/skins/` | 示例皮肤「胭脂」的源文件和打包好的 zip，可直接导入 |
| `scripts/` | 启动器 `start.js`、增量构建 `build.js`、托盘图标生成、Linux 桌面入口安装 |
| `test/` | `node:test` 单元测试，不打网络：缓存、文件存储、B 站接口纯函数、推荐算法、前端数据层、内嵌服务离线路由 |
| `.github/workflows/ci.yml` | push / PR 跑 typecheck、build、`node --check`、单元测试 |
| `types/` / `tsconfig.json` / `tsconfig.web.json` | 共享类型声明、Node 侧 strict 构建配置、前端严格空值检查配置 |
| `dist/` | `tsc` 产物，被 git 忽略；由 `npm start` 自动生成 |
| `verify.ts` | 音轨可用性自检 |
| `docs/` | 架构文档、各期开发方案、审计报告、变更记录、界面预览 |
| `website/` | 官网落地页（单文件 HTML，不参与打包；截图与图标在 `website/assets/` 本地引用；推送 `main` 后由 `.github/workflows/pages.yml` 发布到 GitHub Pages） |

完整架构、路由表、IPC 通道、存储与排障说明见 **[`docs/开发文档-架构与运行.md`](docs/开发文档-架构与运行.md)**（当前事实源）。`docs/` 里 V5/V6 方案文档记录的是历史决策，其中「自绘卡片控制台 / 弹窗定位」部分已在 V7 删除，不要照着实现。

## 边界与已知限制

- 仓库**不含 Electron 二进制**（`node_modules/` 被忽略），clone 后必须 `npm install`；离线环境需自行放置 `node_modules/electron/dist/electron`。
- 仓库也不含编译产物 `dist/`，`npm start` 会自动构建；只有 `tsc` 可用时才需要联网装依赖，构建本身离线可完成。
- 依赖 B 站非公开接口，平台改版后需更新签名与参数。
- 无独立音轨的稿件、已删除或充电专属内容会自动跳过；超长拼盘无法拆成单曲；章节依赖 UP 主设置分段，不保证存在。
- 音轨地址有时效，播放前现取，加载失败自动重取一次；不缓存音轨文件。
- 个性化推荐需要本机行为数据：升级后老数据只反推出「播过」，**要实际听满 8 首（每首 ≥ 30 秒）才会从冷启动切到个性化**；「常听 UP 主」那一路需要登录，未登录时只用相关推荐。
- Linux 托盘依赖桌面环境的 SNI/AppIndicator 支持；托盘不可用时降级为「关闭窗口即退出」。Linux 启动参数中的 `--no-sandbox` 是兼容参数，普通桌面建议评估后移除；macOS/Windows 不会使用这些 Linux 专属参数。托盘图标在 macOS 以模板图渲染（随深浅色反色），Linux/Windows 用彩色图。
- 皮肤只换配色，不改布局和字号，也不支持背景图；界面里仍有少数颜色留给系统控件或封面本身（如封面上的时长角标），不随皮肤变化。
- 尚未验证：大会员扫码与 Hi-Res 音质、切换皮肤时窗口底色是否同步、隐藏后连续播放 10 分钟长测、Windows / macOS 真机、`npm run pack` / `dist` 产物、定时关闭在窗口隐藏到托盘期间是否按时暂停；歌词为计划内未实现。详见 `docs/待处理事项.md`。

## 文档索引

| 文档 | 内容 |
|---|---|
| `docs/开发文档-架构与运行.md` | 当前架构、启动链路、路由与 IPC、数据存储、托盘、验证 |
| `docs/开发方案-V4.md` | 一至四期开发方案与实测记录 |
| `docs/开发方案-托盘常驻V5.md` | 历史方案（卡片控制台，已废弃） |
| `docs/开发方案-V6-托盘定位与数据持久化.md` | 历史方案（数据持久化部分仍有效） |
| `docs/变更说明-托盘交互修复-2026-12-02.md` | 托盘问题四轮排查、D-Bus 实证、Tauri 2 与 WorkBuddy 对照 |
| `docs/审计报告-2026-12-02.md` | 15 项问题审计与修复清单 |
| `docs/审计报告-2026-12-04.md` | 第二次全量审计：4 项 P0、7 项 P1、9 项 P2、6 项 P3、功能与工程化建议 |
| `docs/开发方案-个性化推荐-2026-12-04.md` | 推荐算法设计、接口实测结论、歌单三类判定与实施记录 |
| `docs/开发方案-皮肤插件-2026-12-04.md` | 皮肤机制的设计、已定决策与实施记录 |
| `docs/皮肤制作规范.md` | 皮肤包格式、可改的变量、补充样式规则、打包导入步骤与常见报错 |
| `docs/待处理事项.md` | 待真机验证项、计划内功能与选型 |
| `CHANGELOG.md` | 版本更新记录；未发版的改动记在「未发布」下 |

界面预览截图中的封面、标题与 UP 主名称归原权利人所有，仅用于说明界面。扫码登录那张预览图已做二维码脱敏处理。

## 许可证

[MIT](LICENSE) · Copyright (c) 2026 wwq0327

第三方组件声明见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)：`public/vendor/qrcode.js` 为 qrcode-generator 1.4.4（MIT，Copyright (c) 2009 Kazuhiko Arase），文件头保留原始许可声明。
