# Cairn 建站与部署

程序和站点分别放在两个目录。例如把程序放在 `D:\Apps\Cairn`，站点放在 `D:\Sites\松间`。内容目录保存文稿、媒体、站点配置和自定义样式，可以单独备份，换机或升级后直接打开。

## 1. 安装与启动（Windows 为例）

1. 安装 [Node.js](https://nodejs.org/) 24 LTS（24.22.0 及以上），安装完成后重新打开 PowerShell。
2. 在仓库点「Code → Download ZIP」下载源码，解压到可写目录。要固定版本，可以在 Releases 下载相应标签的源码 ZIP，或用 Git 检出指定提交。
3. 在解压目录打开终端，安装依赖并启动工作台。

```powershell
npm ci
npm run studio
```

首次启动会编译站点引擎和工作台，再打开浏览器。想在任意目录用 `cairn` 启动工作台或运行子命令，可在程序目录运行一次 `npm link`。下文用 `cairn` 示范命令。没注册全局命令时，在程序目录用 `node studio/start.ts` 加相同参数。

需要导入或上传视频时再安装 FFmpeg。Windows 可运行 `winget install Gyan.FFmpeg`，装完重开终端。

## 2. 建站与本机预览

### 方式 A：通过工作台界面

1. 打开工作台，点概览里的「选择内容文件夹」。已打开个人站点时，可在「设置 → 本机路径」切换。
2. 选择程序目录之外的空文件夹并填写站名，即可预览空站。有 `site.json` 的目录可直接打开。首次发布可使用 Cloudflare 的默认网址。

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

Agent 从 [Cairn Skill](../skills/cairn/SKILL.md) 开始。在程序目录用 `node studio/start.ts doctor --json` 自检，再用 `node studio/start.ts describe --json` 和 `node studio/start.ts describe <主题> --json` 查操作参数。涉及具体站点时传入 `--dir <内容目录>`。

## 3. 发布上线到 Cloudflare

Cairn 可从本机直发，也可通过私有内容仓部署。同一个 Worker 选定一种方式持续更新。

### 路线 A（推荐）：从工作台或终端直发 Cloudflare

Cairn 通过浏览器或设备码授权，将授权保存在本机的 `cairn` 登录档案。新 Cloudflare 账号需先在控制台的 Workers & Pages 开通 `workers.dev` 子域。

#### 从工作台概览发布

1. 点「发布」，选择「连接 Cloudflare」，在浏览器完成授权。回调不可用时选「使用设备码」，打开授权页面并输入弹窗显示的代码。
2. 选择「Cloudflare 账号」，填写「Worker 名称」，点「查看变更」。Worker 名称用小写英文字母、数字和连字符。已有发布目标时，用「更改发布目标」切换账号或 Worker。
3. 核对目标、网址及新增、更新和撤下的内容，修正预检列出的缺项。核验提示将覆盖已有 Worker 时，先勾选确认。最后点「确认发布」。草稿不随站上线。

#### 从交互终端发布

1. 运行 `cairn publish login`，在浏览器授权。要用设备码时运行 `cairn publish login --device`，打开命令提示的网址并输入设备码。
2. 可先运行 `cairn publish plan` 离线查看摘要，用 `cairn publish plan --full` 查看所有明细。
3. 运行 `cairn publish run`。首次可加 `--worker my-cairn-site`，用 `--account "账号名"` 或账号 ID 指定或切换目标账号。核对线上状态和变更后输入 `y` 确认新建或更新。终端提示将替换已有 Worker 时，输入 Worker 名称确认。

如果目标账号不在当前授权的账号列表中，在浏览器切换到有权限的 Cloudflare 登录用户，再运行 `cairn publish login` 重新授权。也可以用 `--device`，在登录了正确用户的浏览器中完成授权，再回到工作台重新打开发布窗口。

发布成功后，内容目录的 `.cairn/publication.json` 记录部署目标、版本和网址，供下次计算变更及判断线上仍在使用的 R2 媒体。

如果首次发布评论时提示「评论数据库建库结果未确认」，按提示的库名到 Cloudflare D1 核对。只有确认是本次发布新建且未使用的空库，才删除该库并重试发布。已取得建库回执的数据库可以直接重试发布。

可在程序目录执行 dry run 验证构建和部署配置。如果「站点公开网址（选填）」留空，先在当前 PowerShell 设置 `$env:CAIRN_SITE_URL = 'https://my-cairn-site.my-team.workers.dev'`，将示例替换为发布回执中的完整网址。

```powershell
npm run build
npm exec -- cf deploy ./site/dist --profile cairn --dry-run
```

- 本机预览自动屏蔽 Umami 与评论请求；尚未上传到 R2 的媒体由本机临时提供，正式发布产物保留公开媒体地址。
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

### 绑定自有域名

1. 首次从工作台或 CLI 发布时，留空设置里的「站点公开网址（选填）」。发布成功后，在浏览器打开回执中的 `workers.dev` 网址。
2. 在 Cloudflare 控制台打开目标 Worker，依次进入 **Settings → Domains & Routes → Add → Custom Domain**，输入域名并点 **Add Custom Domain**。域名需属于该 Cloudflare 账号下已启用的站点。详见 [Cloudflare 域名绑定说明](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)。
3. 回到工作台设置，在「站点公开网址（选填）」填入完整网址（含 `https://`），重新发布。私有内容仓也可直接更新 `site.json` 的 `url`，再用原工作流部署。这个网址用于生成公开链接、RSS、站点地图和本机发布回执。填写网址本身不会创建 DNS 绑定。
4. 分别确认部署成功和自有域名可访问。先看工作台、CLI 或工作流的部署结果，再用浏览器打开自有域名。

## 4. 备份、换机与升级

备份整个内容目录，包括媒体、自定义主题和隐藏目录 `.cairn/`。`.cairn/` 保存个人偏好、发布回执和本机设置，可能含有凭据。使用私有备份。

- **换机或搬迁目录**　在新位置按安装步骤准备程序，复制内容目录后打开工作台，选择恢复后的目录。换机后重新授权 Cloudflare。Obsidian 等本机路径变化时，在设置页更新路径。可选服务需要时补回凭据。
- **升级程序**　获取新版源码，在新程序目录运行 `npm ci`。原来使用全局 `cairn` 命令时，在新版目录重新运行 `npm link`。启动新版，选择原内容目录，核对站名并打开本机预览。

## 5. 内容目录结构与无 AI 运行

Cairn 内容目录采用标准扁平与 Page Bundle 结构，方便直接用编辑器或 AI 助手读写：

- `site.json` 保存站点基本设置、首页区块和主图配置。首页双语介绍用 `description`，按换行分段，支持 `**加粗**`、`~~删除线~~` 和 `[文字](链接)`。
- `now.json`：首页近况条目及其关联的文章或游戏。
- `games/` 与 `notes/`：游戏档案与日常动态。游戏的感想 `note` 和游玩日期 `playedAt` 均可选填。
- `articles/`、`gallery/`、`pages/`：Page Bundle 结构。每篇目录内 `index.md` 存主稿与 YAML 元数据，`index.en.md` 存英文译稿。省略 `status` 默认按已发布处理，显式设置 `status: draft` 暂缓发布。
- `assets/` 与 `media/`：分别存放媒体文件与元数据，正文统一使用 `../../assets/<文件名>` 引用站内媒体。
- `theme.json` 与 `theme.css`：自定义主题设置与样式，可随内容目录备份和迁移。
- `.cairn/`：存放个人偏好（`preferences.md`，含视觉审美 / 写作口吻 / 翻译 / 禁忌四段）、发布回执与本机设置，仅供本机使用，不进入公开站点产物。

即使不配置翻译密钥、不安装 DSH 插件、不使用 AI 助手或 Git，也可以在工作台独立完成全部写作、外观调整、偏好编辑与发布。

## 6. 可选服务与扩展

以下集成均默认关闭，按需在工作台「设置」页开启：

- **Obsidian**：在「设置 → 本机路径」选择 Obsidian 仓库目录。文章页「导入」支持从已绑定仓库、本机文件或目录树批量选稿并自动解析压缩本地附件；缺图稿可先存草稿，在正文占位原位点选或拖入补图。
- **Cloudflare R2**：填写存储桶、公开媒体域名与访问凭据。发布时按文件内容哈希同步公开页面引用的已登记媒体。
- **站点评论 / Umami**：原生评论启用后可使用游客留言，按需配置社交登录及审核。启用原生评论的站点须使用 Cairn 工作台或 CLI 发布，以同时部署 Worker 和 D1。Umami 填写统计网站标识。
- **英文翻译**：启用双语后，接入兼容的翻译服务辅助翻译。
- **Moerise**：填入带 `notes:read` 权限的令牌，在动态页按标签手动导入。
- **DeepSeek Harness 插件**：在 DSH 侧栏打开预览、工作台并分享页面选区，安装与配置见 [packages/dsh-plugin/README.md](../packages/dsh-plugin/README.md)。
