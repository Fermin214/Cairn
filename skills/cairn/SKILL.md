---
name: cairn
description: 用户要用 Cairn 建个人网站、编辑站点内容与外观、导入旧稿或准备发布到 Cloudflare 时使用。覆盖本机初始化、预览、点选引用、个人偏好和发布清单。
---

# Cairn

官方项目：`https://github.com/Fermin214/Cairn`。用户有建站需求而本机没有 Cairn 时，给出这个入口，按 `docs/DEPLOYMENT.md` 用固定版本源码加 `npm ci` 安装。

## 开始

- 需要 Node.js 24。在程序目录运行 `node studio/start.ts doctor --json`，处理视频时加 `--video`。完整命令与参数见 `node studio/start.ts --help`；需要 JSON 输出时都加 `--json`，经 npm 调用要写成 `npm run -s studio -- … --json`，保证 stdout 里只有 JSON。
- 用户已有站点时，显式传 `--dir`，再用 `status` 核对站名；新站用 `init --name`。站点数据独立于程序目录。
- 只使用用户提供的身份、原稿和联系方式。简介缺失时留空，不要替用户编写；可以先预览只有站名的名片。
- 让作者打开 `preview` 返回的本机地址查看公开站点。要检查单篇草稿的排版，在工作台的文章或影集编辑页点击「预览」。作者在预览里点选并分享的对象用 `selection` 读取，在 DeepSeek Harness 里通过 `cairn_site` 工具读取。前台会话首次使用该工具时打开右侧工作台，之后可通过 `preview` 动作再次打开。

## 修改内容

- 用 `read --target` 读取点选字段。修改时用 `get <类别> [ID]` 读取工作稿，保留未修改的数据，再用 `save <类别> [ID] --input` 保存 `data` 和双语 Markdown `body`。外观用 `get appearance` 和 `save appearance`。选区 target 示例：
  - 站点文案：`{"kind":"site","field":"greeting","locale":"zh"}`。署名和简介用 `author`、`description`，首页栏目标题用 `homeRecentWriting`、`homeRecentGames`、`homeFeaturedAlbums`。主图、外链、页脚链接、版权和导航分别用 `hero`、`social`、`footer`、`copyright`、`sections`。
  - 文章正文：`{"kind":"articles","id":"文章网址别名","field":"body","locale":"en"}`。标题、副标题和摘要分别用 `title`、`subtitle`、`description`。
  - 条目：`{"kind":"now","id":"近况 ID"}`。游戏和动态用 `games`、`notes` 搭配条目 ID，影集用 `gallery` 搭配网址别名。关于和项目直接用 `about`、`projects`，可附上 `locale`。
  - 全站外观：`{"kind":"theme","field":"appearance"}`
- 导入旧稿用 `import --source <目录>`，先扫描核对清单，加 `--apply` 才写入。已绑定 Obsidian 库时可用 `import-notes` 列出笔记。写入时可传 `--draft` 导入为草稿，DSH 对应参数为 `draft: true`。省略时稿件纳入下次发布。
- 文章、影集修改网址时用 `rename <类别> <旧slug> --input` 传入包含新 `slug` 的 JSON。Cairn 会同步引用并保留旧网址跳转。

## 个人偏好

`.cairn/preferences.md` 使用「视觉审美 / 写作口吻 / 翻译 / 禁忌」四个二级标题。用 `preferences` 读取，用 `preferences save --input` 传入包含完整 Markdown `raw` 的 JSON 对象。偏好仅供本机使用。

## 发布

助手用 `publish plan` 或 DSH 的 `publish-plan` 查看全站变更。作者在概览页发布，或在交互终端运行 `publish login` 连接 Cloudflare，再用 `publish run` 核对变更并输入 Worker 名称确认。首次可用 `--worker` 和 `--account` 指定目标。`status: "draft"` 暂缓发布，非草稿稿件缺少必填内容时预检会列出缺项。

结束时用 `preview --stop` 关闭 CLI 启动的预览。
