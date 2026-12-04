# 第三方组件声明

本项目主体采用 MIT 许可证（见 `LICENSE`）。以下第三方代码随仓库一并分发，其原始版权与许可声明保持不变。

| 组件 | 版本 | 用途 | 许可证 | 版权 |
|---|---|---|---|---|
| qrcode-generator（qrcode.js） | 1.4.4 | `public/vendor/qrcode.js`，前端本地生成扫码登录二维码 | MIT | Copyright (c) 2009 Kazuhiko Arase |

`public/vendor/qrcode.js` 文件头保留了完整的 MIT 许可声明与原始项目地址，未作删改。**关于版本号**：该文件内部没有版本标识，表中的 1.4.4 是按上游 `qrcode-generator` 的发布版本记录的，无法从文件本身核对；升级时需对照上游仓库确认。除该文件外，项目运行时代码不依赖第三方 npm 包；Electron 作为开发/运行时依赖由使用者通过 `npm install` 安装，其许可证见 Electron 项目本身。

界面预览截图中的 B 站封面、标题与 UP 主名称归原权利人所有，仅用于说明应用界面，不随代码授权。
