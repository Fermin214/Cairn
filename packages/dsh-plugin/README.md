# Cairn for DeepSeek Harness

官方 Cairn DSH 插件，兼容 **DeepSeek Harness `0.2.2-rc.5` 及以上版本**。将 Cairn 本机预览、多提案对比、完整工作台切换与页面选区分享接入 DSH 侧栏和对话流。

## 构建与安装

在 `packages/dsh-plugin` 运行：

```bash
npm ci
npm run build
npm run check
npm test
npm pack
```

产物包含 Node 宿主入口（`dist/host.js`）、浏览器侧栏/设置入口（`dist/client.js`）、`icon.svg` 与 `locale/*.json`。将插件包加入 DSH 可读取的插件源并在插件页启用即可，也可在 DSH profile patch 中按需固定路径：

```yaml
- id: cairn
  name: cairn-dsh-plugin
  config:
    programDirectory: 'D:\Apps\Cairn'
    contentDirectory: 'D:\Sites\松间'
```

## 启用、配置与入口

1. **自动发现与图形配置**：插件会自动扫描 `CAIRN_PROGRAM_DIR` / `CAIRN_CONTENT_DIR`、仓库 `.env`、`~/Cairn Site` 与活动中的 `.cairn/studio-session.json`。在 DSH 插件详情页可直接填入程序目录、站点目录或从发现列表一键选中。
2. **可见入口**：启用插件后会弹出引导提示；在右侧栏指南页点击「打开 Cairn 站点预览」，或按快捷键 `Ctrl+Alt+C`（macOS 为 `Cmd+Alt+C`）即可打开 Cairn 侧栏视图。
3. **侧栏与工作台联动**：侧栏顶部工具条支持「站点预览 ↔ 完整工作台」切换（保留当前路由、语言、滚动位置与选区）、多方案提案切换（`.cairn/proposals/`，最多 3 份）及「引用到聊天 / 清除」。
4. **独立选区控件**：预览页选区控制条独立悬浮在视口边缘（不混入网页页脚）；点选对象后点「交给助手」，工具条与侧栏均会持续显示「已交给助手：<对象名> [× 清除]」，并自动向当前对话输入框填入引用标签（若宿主未处于可写对话状态则通过状态条明示）。

插件只停止自己启动且所有会话及界面均已关闭的本机 Cairn 进程，不会误关由用户自行启动的工作台。`cairn_site` 工具支持 `status`、`preview`、`selection`、`read`、`propose`、`proposals`、`discard`、`apply`、`undo` 与 `preferences`。
