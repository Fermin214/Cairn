# Cairn for DeepSeek Harness

官方 Cairn DSH 插件，兼容 **DeepSeek Harness `0.3.0-rc.1` 候选版起**。将 Cairn 本机预览、多提案对比、完整工作台切换与页面选区分享接入 DSH 侧栏和对话流。

## 构建与安装

在 `packages/dsh-plugin` 运行：

```bash
npm ci
npm run build
npm run check
npm test
npm pack
```

产物包含 Node 宿主入口（`dist/host.js`）、浏览器侧栏/设置入口（`dist/client.js`）、`icon.svg` 与 `locale/*.json`。开发链接和安装包都加载 `dist/`。用 `link:` 指向插件目录前先运行 `npm run build`。安装包由 `npm pack` 生成，在 DSH 插件页启用后使用。可在 DSH profile patch 中固定路径：

```yaml
- id: cairn
  name: cairn-dsh-plugin
  config:
    programDirectory: 'D:\Apps\Cairn'
    contentDirectory: 'D:\Sites\松间'
```

## 启用、配置与入口

1. **自动发现与图形配置**：插件会自动扫描 `CAIRN_PROGRAM_DIR` / `CAIRN_CONTENT_DIR`、仓库 `.env`、`~/Cairn Site` 与活动中的 `.cairn/studio-session.json`。在 DSH 插件详情页可填写程序目录、站点目录和 Node 命令，也可从发现列表选站。宿主明确填写的字段优先，并显示为只读；其他字段保存后立即切换连接。
2. **可见入口**：对话页顶栏右上角提供叠石 SVG 图标直达按钮（`icon.svg`），点击一键打开或聚焦右侧栏 `Cairn 工作台`；也可在右侧栏指南页点击入口，或按快捷键 `Ctrl+Alt+Shift+O`（macOS 为 `Cmd+Alt+Shift+O`）唤起。
3. **侧栏与工作台联动**：右侧栏 `Cairn 工作台` 顶栏支持「预览 | 工作台」原地切换与双向路由同步（切换保留提案、选区、语言与页面路径，不结束会话）、刷新与外开独立大窗口，并支持多方案提案切换（`.cairn/proposals/`，最多 3 份）。
4. **扁平选区胶囊与跨入口共享**：预览页选区控制条以单层无套框胶囊悬浮在视口边缘，点击「交给助手」后立即退回单个「点选内容」按钮；引用卡片成功插入聊天输入框后，侧栏顶部不再常驻多占一行（仅插入失败需重试时展示）。无论从 DSH 专用预览还是独立浏览器预览点选，均供 `cairn_site selection` 读取。

插件只停止自己启动且所有会话及界面均已关闭的本机 Cairn 进程，不会误关由用户自行启动的工作台。`cairn_site` 工具支持 `status`、`list`、`get`、`read`、`save`、`delete`、`reorder`、`import-media`、`import-notes`、`publish-check`、`preview`、`selection`、`propose`、`proposals`、`discard`、`apply`、`undo` 与 `preferences`。
