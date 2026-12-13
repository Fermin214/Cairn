# Cairn 建站与部署

Cairn 程序和个人站点数据各放一个目录。站点内容是 Markdown、JSON 和媒体文件，可以只保存在自己的电脑上。需要远端构建时，再把内容放进私有 GitHub 仓库。

## Windows 启动

1. 安装 [Node.js 24 LTS](https://nodejs.org/) 并重新打开 PowerShell。
2. 解压 Cairn 固定版本的源码包到可写目录。也可以用 Git 检出对应提交。
3. 在 Cairn 程序目录运行 `npm ci`，然后运行 `npm run studio`。首次启动会构建本地工作台。
4. 在工作台选择空的内容目录，填站名，即可预览名片。公开网址可在上线前填写。已存在 `site.json` 的目录可直接打开。

需要插入视频时才安装 FFmpeg。Windows 可运行 `winget install Gyan.FFmpeg`，随后重新打开终端。

## 从终端建立空站

```powershell
npm run studio -- doctor
npm run studio -- init --name 松间 --dir D:\Sites\松间
npm run studio -- preview
```

打开 `preview` 返回的本机地址。它显示草稿，供编辑和点选字段。下次运行 `npm run studio` 会打开同一站点。用 `npm run studio -- preview --stop` 关闭终端启动的预览。

## 核对静态部署

Cairn 使用锁定的 `cf` 1.1.0，`cloudflare.config.ts` 定义公开路由，`wrangler.config.ts` 提供静态资源构建设置。Wrangler 由 cf 调用。

1. 在工作台打开「发布」，连接 Cloudflare。默认通过本机浏览器回调完成授权，授权保存在独立的 `cairn` 登录档案；若本机回调不可用可切换设备码。单账号直接选中，多账号从列表选择。终端也可运行 `npm run studio -- publish login`。
2. 填写专用站点标识（默认网址前缀，仅限小写英文字母、数字和横杠 `-`，对应 Cloudflare Worker 名称）。留空公开主站域名时，Cairn 按账号补齐 `workers.dev` 网址。新账号先到 Cloudflare 控制台 **Compute → Workers & Pages** 开通子域，再返回重试。
3. 按作品、语言或设置勾选要发的改动，生成并打开访客版。核对中英文详情、撤下的旧址和媒体后，确认发布。上次上线的内容会留作下次选发的基线。
4. 已有站点缺少基线时，可以从含基线的私人备份恢复、按旧 Actions 部署记录接管，或按清单确认整站上线以建档。

本机访客版屏蔽 Umami 和 Artalk 请求，待上传的 R2 媒体由本机提供，正式产物保留公开地址。直传静态素材单文件上限 25 MiB，超限时换用小文件或使用 R2。

```powershell
npm run build
npm exec -- cf deploy ./site/dist --profile cairn --dry-run
```

命令行选发使用 `publish prepare --worker my-cairn-site`。指定账号用 `--account` 加账号名称。演练可加 `--url https://example.test --dry-run` 以跳过登录。执行 `npm run studio -- publish apply 候选ID` 时，终端会列出范围并要求输入完整候选 ID，追加 `--dry-run` 只演练部署。

### 按旧 Actions 部署记录接管

打开最后一次成功部署的 Actions 记录，核对内容仓和 Cairn 程序实际 checkout 的两个完整提交 SHA，以及部署输出中的 Worker 版本 ID。两个提交须在本机可读。`--source` 指向内容仓的本地 Git 仓库，`--dir` 指向工作台使用的目录，可以是同一个目录。先连接 Cloudflare，再运行以下命令。

```powershell
npm run studio -- publish adopt --dir 站点目录 --source 内容仓目录 --worker Worker名称 --content-commit 内容提交SHA --program-commit 程序提交SHA --version Worker版本ID --run Actions运行链接
```

多账号时加 `--account` 指定账号名称。旧内容提交漏写公开网址时，可用 `--url` 补上该次部署的实际网址。Cairn 核对线上 Worker 版本，在临时目录按部署时的程序与内容提交安装依赖并构建，从产物恢复网址和媒体清单，再把 Actions 运行链接一同存档。接管完成后停用该 Worker 的旧部署工作流。

## 私有备份与换机恢复

已有站点继续放在原目录。如果本机或站点暂不接入 GitHub，只保留内容文件夹本身的备份即可正常使用 Cairn 全部分功能（`studio/` 与 `npm run build` 均不依赖 Git）。

需要远程版本备份时，准备 GitHub 私人仓库并通过 `gh auth login` 登录，在工作台「设置 → 私人备份」填写仓库网址，也可运行 `npm run studio -- backup save --remote https://github.com/OWNER/REPO`。工作稿、主题、必要媒体、已确认的 `.cairn/preferences.md` 偏好规则与最近的公开基线会保存到 `cairn-backup` 分支（未确认的本地学习线索、提案缓存与运行日志不会随备份外传）。如果旧工作流会在备份分支运行，将其触发范围限制到专用发布分支或停用后再试。备份与公开部署可以分别重试。

换机或重装恢复步骤：
1. 在新电脑安装 Node 24 LTS 与 Cairn 程序仓并执行 `npm ci && npm run build:studio`。
2. 检出私人仓库的 `cairn-backup` 分支，向空目录运行 `npm run studio -- backup restore --dir 新内容目录 --source 备份目录`（同时恢复内容、主题、`site.json`、写作源与已确认的 `.cairn/preferences.md`）。
3. 重新运行 `npm run studio -- publish login` 连接 Cloudflare，并在工作台设置页补回 R2 密钥、翻译密钥或 Moerise 令牌；只存于 R2 的媒体依赖原存储桶。

## 旧站升级与无 AI 运行

- **旧站升级**：Cairn 程序代码与站点内容目录分离。升级到新版本 Cairn 时只需更新程序目录（重新 `npm ci && npm run build:studio`），再用工作台或 `--dir` 打开原有内容目录即可；旧站点首次接管线上 Cloudflare Worker 可按上文 `publish adopt` 补建基线。
- **无 AI 运行**：不配置翻译密钥、不安装 DSH 插件、不调用 `skills/cairn/SKILL.md` 时，仍可在工作台直接完成写作、外观调试、个人偏好手写编辑与静默发布全流程。

## 使用 GitHub Actions 实际上线

### Cloudflare 凭据

- **Account ID**：在 Cloudflare 的 **Workers & Pages** 概览页复制账户 ID。
- **个人 API Token**：打开 [个人令牌页面](https://dash.cloudflare.com/profile/api-tokens/)。新控制台从 **Settings → User settings → API credentials → API tokens** 进入，旧控制台从 **My Profile → API Tokens** 进入。
- 用 **Edit Cloudflare Workers** 模板生成令牌，将资源限制在目标账户。使用账户持有的服务令牌时，新控制台从 **Account settings → Account API tokens** 进入，旧控制台从 **Manage account → Account API tokens** 进入。权限细节见 [Cloudflare 官方令牌指南](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)。
- 在私有内容仓的 **Settings → Secrets and variables → Actions** 中保存 `CLOUDFLARE_ACCOUNT_ID` 和 `CLOUDFLARE_API_TOKEN`。

### 部署工作流

在内容仓的默认分支和 `publish` 分支放置 `.github/workflows/deploy.yml`。将 `ref` 改为所用 Cairn 发布版本或完整提交 SHA，将 `my-cairn-site` 改成目标 Worker。内容仓默认分支的常规提交不会触发自动部署。已有覆盖所有分支的旧部署工作流应先停用或收窄触发范围。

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

确认站点 `site.json` 中的 `url` 对应最终访问地址，并把要上线的稿件设为已发布。从 Actions 页选择要部署的分支手动运行工作流，或把核对过的站点内容提交到 `publish` 分支。以此次 Actions 的部署成功结果和访客页面为准。整仓工作流和 Studio 直发只选一路用于同一个 Worker。

绑定域名时打开 **Workers & Pages → 目标 Worker → Settings → Domains & Routes → Add → Custom domain**。绑定后更新 `site.json` 的网址并重新部署，使网页、订阅和 Sitemap 使用一致的链接。

## 可选服务

- **Obsidian**：在「设置 → 本机路径」选择笔记库，文章页的「导入」入口支持从已绑定库、本机文件或文件夹选稿，自动解析本地附件；缺图稿可先存草稿，在正文占位原位点选或拖入补图。
- **R2**：在「设置」填写存储桶、公开媒体域名和访问凭据，发布时上传候选引用的媒体。
- **Artalk、Umami**：在「设置」启用对应服务，并填写评论服务地址或统计网站标识。
- **英文翻译**：启用双语后，在「设置」接入兼容的翻译服务。
- **Moerise**：使用带 `notes:read` 的令牌，在动态页按标签手动导入。
