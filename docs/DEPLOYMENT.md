# Cairn 建站与部署

这份指南既供个人照步骤操作，也供 AI 助手作为安装、建站与发布的标准依据。

Cairn 采用**程序与内容分离**的结构：

- **程序目录（`Cairn`）**：存放网站模板、静态渲染引擎与本地工作台，升级程序时只更新这里。
- **内容目录（例如 `D:\Sites\松间`）**：存放你的文章、照片、游戏记录、动态和站点配置（全部是普通 Markdown、JSON 和媒体文件）。可以只保存在本机，也可以放进你自己的私有 GitHub 仓库做备份或远端部署。

## 1. 安装与启动（Windows 为例）

1. 安装 [Node.js 24 LTS](https://nodejs.org/)，安装完成后重新打开 PowerShell。
2. 获取 Cairn 源码：用 `git clone https://github.com/Fermin214/Cairn.git`，或下载固定版本源码包解压到可写目录（例如 `D:\Apps\Cairn`）。
3. 进入程序目录安装依赖，并注册全局 `cairn` 命令：

```powershell
cd D:\Apps\Cairn
npm ci
npm link
```

4. 注册完成后，以后无论在哪个文件夹打开 PowerShell，直接输入一个词回车即可启动工作台并自动打开浏览器（首次启动会自动编译站点引擎和工作台）：

```powershell
cairn
```

- **不想注册全局命令（或由 AI 助手在程序目录内调用）**：启动工作台改用 `npm run studio`；执行下方各类 CLI 子命令时，在程序目录改用 `node studio/start.ts <子命令>`（或 `npm run -s studio -- <子命令>`，配合 `--json` 时可确保 stdout 只有纯净 JSON）。
- **FFmpeg（可选）**：仅在工作台需要上传短视频时安装。Windows 可运行 `winget install Gyan.FFmpeg`，装完重开终端生效。

## 2. 建站与本机预览

### 方式 A：通过工作台界面

1. 运行 `cairn` 打开工作台，点概览里的「选择内容文件夹」（如果已打开个人站点，之后可在「设置 → 本机路径」切换）。
2. 选择一个空文件夹并填写站名，即可立即预览空站名片；公开网址可等准备上线前再补填。已经存在 `site.json` 的目录可直接打开。

### 方式 B：通过终端或 AI 助手 CLI

```powershell
cairn doctor
cairn init --name 松间 --dir D:\Sites\松间
cairn preview
```

- 打开 `preview` 返回的本机地址，即可以访客视角查看公开内容。
- 查看单篇草稿排版，在工作台的文章或影集编辑页点击「预览」。
- 下次直接输入 `cairn` 会自动打开最近使用的站点。
- 关闭终端启动的预览：`cairn preview --stop`。

> **给 AI 助手的约定**：涉及建站、读写内容、点选引用、偏好维护或查看发布清单时，先阅读 [skills/cairn/SKILL.md](../skills/cairn/SKILL.md)。完整子命令与参数见 `node studio/start.ts --help`，机器调用建议显式传入 `--dir <内容目录> --json`。

## 3. 发布上线到 Cloudflare

Cairn 支持两种上线路线。**同一个 Cloudflare Worker 只选其中一路**，不要交替混用。

### 路线 A（推荐）：从工作台或终端直发 Cloudflare

Cairn 内置锁定的 `cf` 1.1.0 完成 Cloudflare 登录，并通过 Cloudflare API 直接上传静态资源（授权存放在独立的 `cairn` 登录档案，不依赖环境变量中的 API Token）。

1. **连接账号**：在工作台概览打开「发布」连接 Cloudflare（浏览器回调不可用时可切设备码），或在交互终端运行 `cairn publish login`。
2. **填写目标**：填写站点标识（仅限小写英文字母、数字和 `-`，对应 Cloudflare Worker 名称）。「自定义域名（选填）」留空时，Cairn 会按账号补齐 `workers.dev` 地址；新账号需先到 Cloudflare 控制台 **Compute → Workers & Pages** 开通子域，再返回重试。
3. **核对并发布**：稿件默认纳入发布，暂缓上线或需要撤下时标为草稿。在概览里核对全站变更清单后确认发布。首次发布、更换目标或线上版本已被其他工具改动过时，需要再次确认覆盖 Worker。
4. **发布回执**：发布成功后，Cairn 会在内容目录写入 `.cairn/publication.json`，用于下次计算变更、识别 Cloudflare 分配的默认地址，以及保护仍在线上使用的 R2 媒体。

也可以在交互终端直接查看清单并发布：

```powershell
cairn publish plan
cairn publish run
```

首次发布可加 `--worker my-cairn-site` 指定 Worker，多账号可加 `--account` 指定账号。如需单独在本地验证构建与部署配置：

```powershell
npm run build
npm exec -- cf deploy ./site/dist --profile cairn --dry-run
```

**运行时说明**：

- 本机预览自动屏蔽 Umami 与 Artalk 请求；尚未上传到 R2 的媒体由本机临时提供，正式发布产物保留公开媒体地址。
- Cloudflare 静态资源直传单文件上限为 **25 MiB**，超过时请换用更小文件或开启 R2 托管。
- 同一站点的发布与 R2 远端清理互斥执行，如提示已有任务在进行，等当前操作结束后重试。

### 路线 B（可选）：通过 GitHub Actions 从私有内容仓部署

如果希望由 GitHub Actions 在云端构建并部署，需要把内容目录推送到你的私有 GitHub 仓库。

#### 准备 Cloudflare 凭据

- **Account ID**：在 Cloudflare 的 **Workers & Pages** 概览页复制账户 ID。
- **API Token**：打开 [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens/)（新控制台：**Settings → User settings → API credentials → API tokens**；旧控制台：**My Profile → API Tokens**）。
- 使用 **Edit Cloudflare Workers** 模板生成令牌，将权限限制在目标账户。若使用账户级服务令牌，从 **Account settings → Account API tokens**（旧控制台 **Manage account → Account API tokens**）创建。详细权限说明见 [Cloudflare 官方令牌指南](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)。
- 在私有内容仓的 **Settings → Secrets and variables → Actions** 中添加 `CLOUDFLARE_ACCOUNT_ID` 和 `CLOUDFLARE_API_TOKEN`。

#### 配置部署工作流

在内容仓的默认分支和 `publish` 分支添加 `.github/workflows/deploy.yml`，将 `ref` 替换为所用的 Cairn 发布标签或完整提交 SHA，将 `my-cairn-site` 改为你的目标 Worker 名称。常规提交到默认分支不会触发自动部署；如果已有覆盖所有分支的旧工作流，先停用或收窄触发条件。

```yaml
name: Deploy Cairn Site
on:
  push:
    branches: [publish]
  workflow_dispatch:
permissions:
  contents: read
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          path: content
      - uses: actions/checkout@v4
        with:
          repository: Fermin214/Cairn
          ref: PUT_CAIRN_RELEASE_TAG_OR_COMMIT_SHA_HERE
          path: cairn
      - uses: actions/setup-node@v4
        with:
          node-version: '24.22.2'
          cache: npm
          cache-dependency-path: cairn/package-lock.json
      - name: Build static site
        working-directory: cairn
        env:
          CAIRN_CONTENT_DIR: ${{ github.workspace }}/content
        run: |
          npm ci
          npm run build
      - name: Deploy static assets
        working-directory: cairn
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          CAIRN_WORKER: my-cairn-site
        run: npm exec -- cf deploy ./site/dist --profile cairn
```

部署前确认 `site.json` 里的 `url` 与最终访问地址一致，把暂不公开的稿件标为草稿。随后在 Actions 页面手动触发工作流，或将核对后的内容推到 `publish` 分支。

#### 绑定自定义域名

在 Cloudflare 控制台进入 **Workers & Pages → 目标 Worker → Settings → Domains & Routes → Add → Custom domain** 绑定域名，随后更新 `site.json` 中的网址并重新部署一次，确保页面链接、RSS 与 Sitemap 一致。

## 4. 私有备份与换机恢复

用私有 Git 仓库或网盘备份你的内容目录即可。主题外观、文稿与本机媒体都在其中；`.cairn/` 还保存个人偏好、发布回执和本机设置，里面可能包含本地凭据，请勿公开分享。

换电脑或重装系统后的恢复步骤：

1. 在新电脑安装 Node 24 LTS，获取 Cairn 程序仓并执行 `npm ci && npm link`（或 `npm run build:studio`）。
2. 恢复备份的内容目录，运行 `cairn` 启动工作台并打开该目录。
3. 运行 `cairn publish login`（或在工作台「发布」里重新连接 Cloudflare），在工作台「设置」页补回 R2 密钥、翻译密钥或 Moerise 令牌。

## 5. 内容目录结构与无 AI 运行

Cairn 内容目录采用标准扁平与 Page Bundle 结构，方便直接用编辑器或 AI 助手读写：

- `site.json`：站点基本设置、首页区块、主题外观与主图配置（主图仅保存 `mediaId` 及焦点坐标 `x`/`y`）。
- `now.json`：首页近况条目及其关联的文章或游戏。
- `games/` 与 `notes/`：游戏档案（短评 `note` 为选填）与日常动态条目。
- `articles/`、`gallery/`、`pages/`：Page Bundle 结构。每篇目录内 `index.md` 存主稿与 YAML 元数据，`index.en.md` 存英文译稿。省略 `status` 默认按已发布处理，显式设置 `status: draft` 暂缓发布。
- `assets/` 与 `media/`：分别存放媒体文件与元数据，正文统一使用 `../../assets/<文件名>` 引用站内媒体。
- `.cairn/`：存放个人偏好（`preferences.md`，含视觉审美 / 写作口吻 / 翻译 / 禁忌四段）、发布回执与本机设置，仅供本机使用，不进入公开站点产物。

即使不配置翻译密钥、不安装 DSH 插件、不使用 AI 助手或 Git，也可以在工作台独立完成全部写作、外观调整、偏好编辑与发布。

## 6. 可选服务与扩展

以下集成均默认关闭，按需在工作台「设置」页开启：

- **Obsidian**：在「设置 → 本机路径」选择 Obsidian 仓库目录。文章页「导入」支持从已绑定仓库、本机文件或目录树批量选稿并自动解析压缩本地附件；缺图稿可先存草稿，在正文占位原位点选或拖入补图。
- **Cloudflare R2**：填写存储桶、公开媒体域名与访问凭据。发布时按文件内容哈希同步公开页面引用的已登记媒体。
- **Artalk / Umami**：启用并填写评论服务地址或统计网站标识。
- **英文翻译**：启用双语后，接入兼容的翻译服务辅助翻译。
- **Moerise**：填入带 `notes:read` 权限的令牌，在动态页按标签手动导入。
- **DeepSeek Harness 插件**：在 DSH 侧栏打开预览、工作台并分享页面选区，安装与配置见 [packages/dsh-plugin/README.md](../packages/dsh-plugin/README.md)。
