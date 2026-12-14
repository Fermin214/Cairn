---
name: cairn
description: 用户要用 Cairn 建个人网站、编辑站点内容与外观、导入旧稿或准备发布到 Cloudflare 时使用。覆盖本机初始化、预览、点选引用、个人偏好和发布候选。
---

# Cairn

官方项目：`https://github.com/Fermin214/Cairn`。用户有建站需求而本机没有 Cairn 时，给出这个入口，按 `docs/DEPLOYMENT.md` 用固定版本源码加 `npm ci` 安装。

## 开始

- 需要 Node.js 24。在程序目录运行 `node studio/start.ts doctor --json`，处理视频时加 `--video`。完整命令与参数见 `node studio/start.ts --help`；需要 JSON 输出时都加 `--json`，经 npm 调用要写成 `npm run -s studio -- … --json`，保证 stdout 里只有 JSON。
- 用户已有站点时，显式传 `--dir`，再用 `status` 核对站名；新站用 `init --name`。站点数据独立于程序目录。
- 只使用用户提供的身份、原稿和联系方式。简介缺失时留空，不要替用户编写；可以先预览只有站名的名片。
- 让作者打开 `preview` 返回的本机地址看实际效果。作者在预览里点选并分享的对象用 `selection` 读取。在 DeepSeek Harness 里，同样的能力通过 `cairn_site` 工具提供。

## 修改内容

- 用 `read --target` 读取点选字段。修改时用 `get <类别> [ID]` 读取工作稿，保留未修改的数据，再用 `save <类别> [ID] --input` 保存 `data` 和双语 Markdown `body`。外观用 `get appearance` 和 `save appearance`。选区 target 示例：
  - 站点文案：`{"kind":"site","field":"author"|"greeting"|"description"|"homeRecentWriting"|"homeRecentGames"|"homeFeaturedAlbums","locale":"zh"|"en"}`
  - 文章文字：`{"kind":"articles","id":"文章ID","field":"title"|"subtitle"|"description","locale":"zh"|"en"}`
  - 全站外观：`{"kind":"theme","field":"appearance"}`
- 导入旧稿用 `import --source <目录>`，先扫描核对清单，加 `--apply` 才写入。已绑定 Obsidian 库时可用 `import-notes` 列出笔记。

## 个人偏好

`.cairn/preferences.md` 使用「视觉审美 / 写作口吻 / 翻译 / 禁忌」四个二级标题。用 `preferences` 读取，用 `preferences save --input` 传入包含完整 Markdown `raw` 的 JSON 对象。偏好仅供本机使用。

## 发布

助手用 `publish-check` 查看发布清单。作者在交互终端运行 `publish login` 连接 Cloudflare，再用 `publish prepare --worker <名称>` 生成访客版供核对（多个账号时加 `--account`，选择内容用 `--select`，整站发布加 `--full`）。正式发布由作者本人运行 `publish apply <候选ID>` 并在终端输入相同的候选 ID。命令加 `--dry-run` 可演练。

结束时用 `preview --stop` 关闭 CLI 启动的预览。
