# Cairn

一套面向单人创作者的双语静态个人网站与本地写作工作台。

*A calm, bilingual static personal website paired with a local writing studio — plain Markdown source, zero server maintenance.*

我的网站：[hifermin.com](https://hifermin.com)

## 用 AI 建站

把这个仓库地址和你的建站要求一起发给能操作本机文件的助手。例如「用我选的旧文章搭一座叫松间的中文站，先打开本机预览」。让助手从 [Cairn Skill](skills/cairn/SKILL.md) 开始，并按 [Windows 建站指南](docs/DEPLOYMENT.md) 安装和启动。DeepSeek Harness 可安装 [Cairn 插件](packages/dsh-plugin/README.md) 在聊天旁打开预览并分享选区。

![公开站首页](docs/images/site-home.jpg)

![公开站游戏档案](docs/images/site-games.jpg)

![公开站相册](docs/images/site-gallery.jpg)

![本地写作工作台](docs/images/studio-writing.jpg)

![中英双语对照写作](docs/images/studio-compare.jpg)

---

## 这是什么

Cairn 由两部分组成：

- **公开静态站（`site/`）**：基于 Astro 7 构建，零后端数据库、零服务器维护，可直接免费托管在 Cloudflare Workers Static Assets。包含**文章、游戏记录、图文影集、日常动态、项目、关于**六个频道，支持中英双语或纯中文单语、浅色/深色主题、RSS 与 Sitemap。
- **本地工作台（`studio/`）**：只运行在自己电脑上的写作与出版台，用完即关，公网不留后台入口。支持所见即所得 Markdown 写作、中英双语对照、Obsidian 批量或整目录导入（含配图与视频）、自动压缩 WebP 与 1080p 视频、一键本地预览与同步发布。

所有内容以纯文本 Markdown 与 JSON 保存在你自己的内容文件夹里，不锁死任何工具。

## 主要特性

- **统一写作体验**：文章、影集、项目、关于共用同一套稿纸编辑器，图片与视频直接拖入正文；影集自动提取正文照片生成照片流与照片墙。
- **Obsidian 友好**：可从绑定的仓库选稿，也可选择笔记文件和目录树批量导入，自动解析并压缩本地配图和视频。
- **按需扩展，零强制依赖**：图片可本地打包或托管至 Cloudflare R2；评论（Artalk）、访问统计（Umami）、AI 英文翻译辅助与 [Moerise](https://moerise.hifermin.com)（我做的另一个开源笔记工具）动态导入均为可选开关，不配置不影响正常建站。
- **程序与内容分离**：`Cairn` 程序仓只负责网站模板与工作台，你的文章、照片和配置放在独立的私有内容文件夹中，升级程序不会覆盖个人数据。

## 快速体验（3 步在本地跑起来）

需要本机已安装 **Node.js 24+** 与 **Git**（如需在工作台处理短视频，再可选安装 FFmpeg）。

```bash
git clone https://github.com/Fermin214/Cairn.git
cd Cairn
npm ci
npm link
```

安装完成后，在任意终端目录直接输入一行命令启动工作台并自动打开浏览器：

```bash
cairn
```

首次打开会加载内置示例站，方便直接体验写作、相册、双语对照与本地预览。准备好建立自己的网站时，点概览顶部的「选择内容文件夹」即可开始。

> 不想全局链接也可以在仓库目录内运行 `npm run studio`。

## 建站与免费上线

完整的新手部署指南见 **[部署与建站指南](docs/DEPLOYMENT.md)**，涵盖：

1. 在 Windows 安装 Node 24，从固定版本的仓库启动工作台
2. 建立独立的内容目录，先预览空站名片或已有文章
3. 核对全站变更并发布到 Cloudflare，或接入单独触发的 GitHub Actions 部署
4. 按需配置 R2、Obsidian、Artalk、Umami、英文翻译与 Moerise

## 目录结构

```text
packages/shared/      共享数据结构、Markdown 解析、偏好与校验规则
packages/dsh-plugin/  DeepSeek Harness 插件（侧栏预览、工作台、选区分享）
site/                 Astro 7 静态公开站
studio/               本地写作工作台（React + Vite + Fastify）与统一 CLI
examples/content/     内置中英双语示例内容（零私人数据）
docs/                 设计规范（DESIGN-SYSTEM.md）与部署指南（DEPLOYMENT.md）
```

> Cairn 的全部建站、写作、外观调整与发布能力均可在无 AI 助手、无 Git 环境的本机纯目录中通过 `studio/` 或 `npm run studio` 独立完成。

## 常用开发命令

```bash
npm run dev          # 静态构建公开站并启动本机预览
npm run build        # 构建公开静态站（读取 CAIRN_CONTENT_DIR，默认 examples/content）
npm run studio       # 启动本地写作工作台
npm run check        # 全仓类型检查、内容校验与 Astro 检查
npm test             # 运行单元测试
```

## License

[MIT](LICENSE)
