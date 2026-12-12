# Cairn for DeepSeek Harness

插件把 Cairn 的本机编辑预览放到 DSH 侧栏，并将作者主动分享的字段交给同一会话。程序与插件分别安装，插件包无需打入 Studio 或 Astro。

## 构建与安装

从 `packages/dsh-plugin` 运行 `npm ci`、`npm run check`、`npm test`、`npm pack`。包内含宿主和侧栏两个入口。目标 DSH 接口版本为 `0.3.0-alpha.1`，对应官方源码提交 `741a7ae`。将构建包加入该 DSH 安装可读取的插件源，或在 DSH 开发环境中按下面的 profile 行加载构建包。

```yaml
- id: cairn
  name: cairn-dsh-plugin
  config:
    programDirectory: 'D:\Apps\Cairn'
    contentDirectory: 'D:\Sites\松间'
```

程序目录先按 Cairn 部署指南完成安装，运行 `npm run build:studio` 生成手动编辑界面。`node` 配置可指向已安装的 Node 24。插件会接续已有工作台，或在同一台机器上启动预览服务。

## 打开与点选

1. 在 DSH 用户会话让助手用 `cairn_site` 打开预览。返回地址可通过聊天的浏览器侧栏打开，也可运行「打开 Cairn 预览」命令并粘贴完整地址。
2. 在页面底部点「点选内容」，点目标后选择「交给助手」。助手调用 `selection` 取得对象、语言、版本和当前字段。
3. 在侧栏核对提案效果，或使用返回的工作台地址接着手动编辑。会话退出时释放分享的选区。插件卸载时只关闭自身启动且会话已释放的服务。

Desktop 使用官方 Browser tab。Web 须在宿主 profile 启用 `ui-sidebar-browser`，浏览器受限时可在系统浏览器打开返回的同机地址。工具提供状态、预览、选区、字段读取、提案、采纳和撤销。
