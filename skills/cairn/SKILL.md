---
name: cairn
description: 用户要用 Cairn 建个人网站、编辑站点内容与外观、导入旧稿或准备发布到 Cloudflare 时使用。覆盖本机初始化、预览、点选引用、个人偏好和发布清单。
---

# Cairn

源码仓库 `https://github.com/Fermin214/Cairn`。本机未安装时，按 [建站与部署指南](../../docs/DEPLOYMENT.md) 获取固定版本源码并运行 `npm ci`。

## 开始

- 在程序目录先运行 `node studio/start.ts doctor --json`，处理视频时加 `--video`。命令、字段和示例以 `node studio/start.ts describe [主题|--all] --json` 为准。常规建站直接使用工作台和 CLI，无需翻阅 `studio/src` 或 `site/src`。
- 现有站点显式传 `--dir`，用 `status` 核对站名。新站用 `init --name`。首次建站缺少目录或语言等关键信息时合并为一次确认并给出推荐选项，例如程序放 `~/Cairn`、内容放 `~/Documents/<站名>`。尊重用户原稿和语言，缺失的个人信息留空。
- 有可用的 DSH 插件时，先核对站点和 `cairn_site` 支持的动作，缺少的操作用同站 CLI 完成。CLI 用 `preview --session <ID>` 为本次任务开启独立预览，再用 `selection --session <ID>` 读取作者分享的选区。收尾时用相同的 `--dir` 和会话 ID 执行 `preview --stop --session <ID>`。

## 修改内容

- JSON 输入优先用 `--input "@文件路径"`（UTF-8，相对路径从调用目录解析）或 `--input -`（标准输入）。PowerShell 中给整个 `@路径` 加引号，即使路径没有空格。
- 用 `read --target` 读取点选字段。改站点的部分字段优先使用 `site update --input`，DSH 用 `site-update`。通用编辑先 `get`，再按 `describe content` 用 `save` 和 `baseRevision` 保存。首页主图 `hero` 为可选的 `{ mediaId, x, y }`，设为 `null` 清除。首页介绍 `description` 支持分段、加粗、删除线和链接。外观统一宋体内容字体，配色和自定义样式查 `describe appearance`，本机私有偏好查 `describe preferences`。
- 动态正文 `text` 支持 Markdown，单回车换行。附件用 `images`，最多九张图片或一段短视频；纯媒体动态用 `text: {}`。新建动态可设置 ISO 格式 `createdAt` 区分同日的发布时间。
- 用 `now add "文字"` 或 `now add --input` 追加单条近况，保留已有条目。已发布近况显示在首页，检查返回的 `id`、`visible` 和 `preview`。
- 用 `games add --input`、`games update --input` 或 `import-media --input` 按业务分别批量写入。新游戏默认是草稿；`playedAt` 选填，只知道年份时保留 `year` 即可。按逐项结果修正并重试失败项，遇到冲突先重读记录。媒体结果提供来源和媒体 ID。
- 用 `import --source <目录>` 只读扫描，核对 `rows` 中的分类、日期、网址、草稿状态与附件问题。保留选中行的 `revision`，用 `import --source <目录> --input "@selected.json" --apply` 执行。导入随稿解析 frontmatter 的本地 `cover` 和无后缀图片、视频，视频需 FFmpeg。新文章默认存为草稿；DSH 写入同样要显式传 `apply: true`。

## 发布

- `publish plan` 默认返回紧凑摘要并保留全部异常，`--full` 查看全部明细。DSH 用 `publish-plan`，传 `full: true` 查看明细。
- 由作者在概览确认发布，或在交互终端用 `publish login` 授权、`publish run` 核对并确认。先用默认 `workers.dev` 网址发布，随后到 Cloudflare 的 Worker 绑定自有域名，再填入「站点公开网址（选填）」并重新发布。域名绑定与访问核对见[部署指南](../../docs/DEPLOYMENT.md)。
- 配置 Cloudflare R2 时，可用内置 `npm exec -- cf ...` 创建存储桶、绑定自定义域名，再填入工作台的 R2 配置。默认 `cairn` 授权仅用于 Workers 发布，不要扩大权限；建桶和绑域名另用有相应权限的 `cf` 登录，该管理授权与 Cairn 上传媒体所用的 R2 S3 访问密钥独立。
