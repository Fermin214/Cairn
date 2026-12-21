# Cairn 开发指南

`packages/shared` 提供共享类型、Zod 结构、Markdown 和偏好规则，`site` 是 Astro 静态站，`studio` 提供本地工作台和 `cairn` CLI。`packages/dsh-plugin` 独立于根目录的 npm workspaces。

## 验证

- 与 CI 一致，依次运行 `npm run check`、`npm test`、`npm run build`、`node --input-type=module -e "import { checkAssetSizes } from './studio/src/server/publish.ts'; checkAssetSizes('site/dist')"` 和 `npm run build:studio`。
- `node site/tests/soft-navigation.ts` 独立验证软导航首帧；完整公开站浏览器测试还需要 `npm run build` 生成的静态产物。用 `npm run preview` 提供 `site/dist`，或将 `CAIRN_PREVIEW_URL` 指向静态预览地址，再运行 `npm run test:browser`。站点地图由静态构建生成。
- 工作台浏览器测试在 `npm run build:studio` 后运行 `npm run test:studio-e2e`，可用 `CAIRN_SCREENSHOTS=<dir>` 保存截图。
- 在 `packages/dsh-plugin` 依次运行 `npm ci`、`npm run build`、`npm run check` 和 `npm test`。单测会读取 `dist/host.js`。

## 源码约束

- Windows 10/11 是主平台。使用 `node:path` 和 `pathToFileURL` 处理路径，支持空格、反斜杠和 CJK 字符。
- 仓库不包含个人数据。构建从 `CAIRN_CONTENT_DIR` 读取内容，默认为 `examples/content`。偏好和本机学习线索不得进入公开产物、RSS、站点地图或诊断。
- 所有站点功能均可脱离 AI 和 Git 使用。AI、DSH、翻译和外部服务均为可选。
- 不做全站搜索，优先使用成熟的库。
- 界面、CSS、文案及布局遵循 [设计系统](DESIGN-SYSTEM.md) 和 `scripts/source-rules.test.ts`。
- `skills/cairn/SKILL.md` 与 `packages/dsh-plugin` 是面向使用者的 Agent 接口，CLI 或工具行为变化时同步更新。
