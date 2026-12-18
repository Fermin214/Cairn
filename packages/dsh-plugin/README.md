# Cairn for DeepSeek Harness

Cairn 的 DeepSeek Harness 插件，兼容 **DeepSeek Harness `0.3.0-rc.1` 候选版起**。在 DSH 侧栏打开 Cairn 本机预览与工作台，把页面点选内容引用到对话。

## 构建与安装

先在 Cairn 仓库根目录运行 `npm ci`，安装共享源码所需的依赖。再进入 `packages/dsh-plugin`，运行以下命令。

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

宿主通过 Cairn 本地 API 访问站点。浏览器入口只使用自身的浏览器模块、DSH 界面组件和 Cairn 的共享路由与栏目定义，`npm run check` 校验打包边界。

## 启用、配置与入口

1. **自动发现与图形配置**：插件会自动扫描 `CAIRN_PROGRAM_DIR` / `CAIRN_CONTENT_DIR`、仓库 `.env`、`~/Cairn Site` 与活动中的 `.cairn/studio-session.json`。在 DSH 插件详情页可填写程序目录、站点目录和 Node 命令，也可从发现列表选站。宿主明确填写的字段优先，并显示为只读；其他字段保存后立即切换连接。
2. **打开工作台**：当前对话首次调用 `cairn_site` 时自动打开右侧 Cairn 工作台。关闭后，调用 `preview` 可再次打开。也可点击对话右上角的 Cairn 图标、右侧栏指南入口，或按 `Ctrl+Alt+Shift+O`（macOS 为 `Cmd+Alt+Shift+O`）。
3. **侧栏与工作台联动**：右侧栏 `Cairn 工作台` 可在「预览 | 工作台」之间切换。已有选区时，工作台打开对应条目或面板，并使用正文实际显示的语言。支持刷新和独立窗口。
4. **选区分享**：可点选站点文案、主图、近况、外链、导航、页脚、作品和正文。在 DSH 预览或独立浏览器预览点击「交给助手」，引用卡片会插入聊天输入框，助手通过 `cairn_site` 的 `selection` 读取。
5. **发布清单**：助手通过 `cairn_site` 的 `publish-plan` 查看全站变更，作者在工作台或交互终端确认发布。

插件只停止自己启动、且所有会话和界面都已关闭的本机 Cairn 进程，不会关掉用户自己启动的工作台。
