# Cairn

面向单人创作者的双语静态个人网站与本地写作工作台。

示例主站：[hifermin.com](https://hifermin.com)

![公开站首页](docs/images/site-home.jpg)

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

## 公开静态站

使用 Astro 7 生成静态页面，可托管在 Cloudflare Workers Static Assets。内置文章、游戏、影集、动态、项目和关于六个频道，首页可展示近况。支持纯中文或中英双语、浅色与深色主题、RSS 与 Sitemap。

**阅读体验**　文章支持正文图片、代码和目录，可按需显示预计阅读时间。

![公开站文章阅读页](docs/images/site-reading.jpg)

**游戏记录**　按游玩年份陈列游戏封面和感想，可补写年度寄语，也可关联完整的玩后感文章。

![公开站游戏记录墙](docs/images/site-games.jpg)

## 本地写作工作台

工作台在自己的电脑上运行，支持所见即所得的 Markdown 编辑和中英双语对照。图片和视频可直接拖入正文，自动压缩为 WebP 图片和最高 1080p 的视频。可以从 Obsidian 仓库选稿，也可以批量导入笔记目录和配图。影集可从正文提取照片，生成照片流与照片墙。

![工作台文章写作页](docs/images/studio-writing.jpg)

在网站设计里边改首页、配色和排版边看效果。发布前可核对全站变更，再从工作台发布到 Cloudflare。

![工作台网站设计实时画布](docs/images/studio-design.jpg)

文稿、照片、站点配置和自定义样式都保存在独立的内容文件夹。换机时复制这个文件夹，升级程序后在工作台重新打开即可。

**按需扩展**　媒体默认随站打包，也可托管至 Cloudflare R2。原生评论（Cloudflare D1）、访问统计（Umami）、AI 英文翻译和 [Moerise](https://moerise.hifermin.com) 动态导入可按需启用。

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
