# Cairn

面向单人创作者的双语静态个人网站与本地写作工作台。

*A calm, bilingual static personal website paired with a local writing studio — plain Markdown source, zero server maintenance.*

示例主站：[hifermin.com](https://hifermin.com)

## 用 AI 建站

把本仓库地址和你的需求直接发给能操作本机文件的 AI 助手（例如「帮我建一个叫松间的中文个人站，导入我选的几篇旧文章并打开本机预览」）。让助手从 [Cairn Skill](skills/cairn/SKILL.md) 开始，按 [建站与部署指南](docs/DEPLOYMENT.md) 安装和启动。使用 DeepSeek Harness 时，还可安装 [Cairn 插件](packages/dsh-plugin/README.md)，在聊天侧栏直接预览页面并点选内容交给助手修改。

![公开站首页](docs/images/site-home.jpg)

![公开站游戏档案](docs/images/site-games.jpg)

![公开站相册](docs/images/site-gallery.jpg)

![本地写作工作台](docs/images/studio-writing.jpg)

![中英双语对照写作](docs/images/studio-compare.jpg)

---

## 这是什么

Cairn 由两部分组成：

- **公开静态站（`site/`）**：基于 Astro 7 生成纯静态页面，无后端数据库、无服务器运维，可直接免费托管在 Cloudflare Workers Static Assets。内置**文章、游戏、影集、动态、项目、关于**六个频道与首页近况，支持纯中文或中英双语、浅色/深色主题、RSS 与 Sitemap。
- **本地工作台（`studio/`）**：只在自己电脑上运行，用完即关，公网不留后台入口。提供所见即所得 Markdown 写作、中英双语对照、Obsidian 选稿与目录导入、自动压缩 WebP 图片与 1080p 视频、本机预览，以及核对全站变更后直接发布到 Cloudflare。

你的文章、照片和站点配置全部以纯文本 Markdown 和 JSON 保存在独立的内容文件夹里，与程序代码彻底分开，升级程序不会覆盖个人数据。

## 主要特性

- **统一写作与媒体处理**：文章、影集、项目、关于共用同一套稿纸编辑器，图片和视频直接拖入正文；影集自动提取正文照片生成照片流与照片墙。
- **Obsidian 友好**：可绑定本地仓库选稿，也可直接选择笔记文件或整棵目录树批量导入，自动解析并压缩本地配图与视频；缺图稿可先存草稿并在正文原位补图。
- **按需扩展，零强制依赖**：媒体默认随站打包，也可托管至 Cloudflare R2；评论（Artalk）、访问统计（Umami）、AI 英文翻译与 [Moerise](https://moerise.hifermin.com)（我的另一个开源笔记工具）动态导入均为可选开关，不配置不影响正常建站与发布。
- **本地独立可用**：所有建站、写作、外观调整与发布流程都可以在工作台内直接完成，不强制依赖 AI 助手或 Git。

## 快速上手

本机需要 **Node.js 24+**（克隆仓库需要 Git；需要在工作台处理视频时再可选安装 FFmpeg）。

```bash
git clone https://github.com/Fermin214/Cairn.git
cd Cairn
npm ci
npm link
```

安装完成后，以后在任意终端目录直接输入一行命令，就能启动工作台并自动打开浏览器：

```bash
cairn
```

首次运行会自动编译站点引擎和工作台，并打开内置示例站，方便直接体验写作、相册、双语对照与本机预览。准备建立自己的网站时，点概览里的「选择内容文件夹」即可开始。

> 不想注册全局命令，也可以直接在仓库目录内运行 `npm run studio`。

## 建站与部署

完整指南见 **[建站与部署指南](docs/DEPLOYMENT.md)**，涵盖：

1. 在 Windows 安装 Node 24 与全局 `cairn` 命令（含命令行与 AI 助手用法）
2. 建立独立内容目录，在本地预览空站名片或已有稿件
3. 从工作台一键直发到 Cloudflare，或接入 GitHub Actions 从私有内容仓部署
4. 私有备份与换机恢复，以及按需配置 Obsidian、R2、Artalk、Umami、英文翻译与 Moerise

## 目录结构

```text
packages/shared/      共享数据结构、Markdown 解析、偏好与校验规则
packages/dsh-plugin/  DeepSeek Harness 插件（侧栏预览、工作台、选区分享）
site/                 Astro 7 静态公开站与渲染引擎
studio/               本地写作工作台（React + Vite + Fastify）与统一 CLI
skills/cairn/         AI 助手建站与维护 Skill
examples/content/     内置中英双语示例内容（不含任何个人数据）
docs/                 设计规范（DESIGN-SYSTEM.md）与部署指南（DEPLOYMENT.md）
```

## 常用开发命令

```bash
npm run dev          # 静态构建公开站并启动本机预览
npm run build        # 构建公开静态站（读取 CAIRN_CONTENT_DIR，默认 examples/content）
npm run studio       # 启动本地写作工作台
npm run build:studio # 预编译站点渲染引擎与工作台前后端
npm run check        # 全仓类型检查、内容校验与 Astro 检查
npm test             # 运行单元测试与架构护栏检查
```

## License

[MIT](LICENSE)
