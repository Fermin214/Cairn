# Cairn

面向单人创作者的双语静态个人网站与本地写作工作台。

*A bilingual static personal website with a local Markdown writing studio.*

示例主站：[hifermin.com](https://hifermin.com)

## 快速上手

**自己建站**　安装 Node.js 24 LTS（24.22.0 及以上），在仓库点「Code → Download ZIP」下载源码并解压。在解压目录的终端运行 `npm ci`，再运行 `npm run studio`。工作台首次启动会编译并打开示例站。在概览点「选择内容文件夹」，选程序目录之外的空文件夹建站，或打开已有站点。工作台可以独立完成写作、预览和发布，无需 AI 或 Git。

**交给 Agent**　把仓库地址、站名和需求发给任意能操作本机的 Agent，请它从 [Cairn Skill](skills/cairn/SKILL.md) 开始。Agent 可用 CLI 完成建站和维护。使用 DeepSeek Harness 时，还可安装 [Cairn 插件](packages/dsh-plugin/README.md)，在侧栏预览、点选内容交给助手修改。

在程序目录运行以下轻量命令，查询安装状态、操作签名和输入示例。它们无需先构建工作台或站点。

```bash
node studio/start.ts doctor --json
node studio/start.ts describe --json
node studio/start.ts describe games --json
node studio/start.ts --help
```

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

文稿、照片、站点配置和自定义样式都保存在独立的内容文件夹。搬迁或换机时复制这个文件夹，升级时换新版程序，然后在工作台重新打开原站点。

## 主要特性

- **统一写作与媒体处理**：文章、影集、项目、关于共用同一套稿纸编辑器，图片和视频直接拖入正文；影集自动提取正文照片生成照片流与照片墙。
- **Obsidian 友好**：可绑定本地仓库选稿，也可直接选择笔记文件或整棵目录树批量导入，自动解析并压缩本地配图与视频；缺图稿可先存草稿并在正文原位补图。
- **按需扩展，零强制依赖**：媒体默认随站打包，也可托管至 Cloudflare R2；评论（Artalk）、访问统计（Umami）、AI 英文翻译与 [Moerise](https://moerise.hifermin.com)（我的另一个开源笔记工具）动态导入均为可选开关，不配置不影响正常建站与发布。
- **本地独立可用**：所有建站、写作、外观调整与发布流程都可以在工作台内直接完成，不强制依赖 AI 助手或 Git。

## 建站与部署

安装、全局 `cairn` 命令、Cloudflare 发布与域名绑定、备份换机和可选服务的步骤见 [建站与部署指南](docs/DEPLOYMENT.md)。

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
