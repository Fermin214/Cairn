# 给 Agent 的说明

Cairn 是供一位作者管理的个人网站系统，支持纯中文或中英双语。默认打开 `examples/content` 中的示例站。帮用户建站和维护内容时先读 [Cairn Skill](skills/cairn/SKILL.md)，开发 Cairn 程序时读 [开发指南](docs/DEVELOPMENT.md)。

## 最常见的任务：帮使用者建站与维护个人站

内容和媒体放在程序目录之外的独立内容目录。常规建站、编辑和预览通过工作台或 CLI 完成，无需修改 `site/`、`studio/` 或 `packages/` 源码，也无需跑 `npm test`、`npm run build` 或浏览器测试。

先用 `node studio/start.ts doctor --json` 检查环境和站点目录。用 `node studio/start.ts describe --all --json` 查询命令、字段和示例。

这些事要问使用者本人，缺少的关键信息合并为一次确认。

- 站名与内容目录位置。建议程序放在 `~/Cairn`，个人站放在 `~/Documents/<站名>`。
- 使用纯中文还是中英双语。
- 首页开场和介绍，以及使用哪张头像或主图。
- 是否通过 Cloudflare 公开发布。

## 修改 Cairn 程序源码时

使用者明确要求开发、修复或改造 Cairn 本身时，阅读 [开发指南](docs/DEVELOPMENT.md) 并执行其中对应的验证命令。

- Windows 10/11 是主平台，路径须支持空格、反斜杠和中文等 CJK 字符。
- 仓库不存个人数据，私有偏好与本机学习线索不进入公开产物或诊断。
- Cairn 可脱离 AI 和 Git 独立使用，AI 助手、DSH、翻译及外部服务均为可选。
- 界面、样式、文案及布局遵循 [设计系统](docs/DESIGN-SYSTEM.md)。
