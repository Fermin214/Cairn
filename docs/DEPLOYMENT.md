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

打开 `preview` 返回的本机地址，以访客视角查看公开内容。要看单篇草稿，在工作台的文章或影集编辑页点击「预览」。下次运行 `npm run studio` 会打开同一站点。用 `npm run studio -- preview --stop` 关闭终端启动的预览。

## 核对静态部署

Cairn 使用锁定的 `cf` 1.1.0 登录 Cloudflare，工作台通过 Cloudflare API 直传静态资源。

1. 在工作台概览打开「发布」，连接 Cloudflare。授权保存在独立的 `cairn` 登录档案。浏览器回调不可用时可切换设备码。终端也可运行 `npm run studio -- publish login`。
2. 填写专用站点标识（默认网址前缀，仅限小写英文字母、数字和横杠 `-`，对应 Cloudflare Worker 名称）。留空公开主站域名时，Cairn 按账号补齐 `workers.dev` 网址。新账号先到 Cloudflare 控制台 **Compute → Workers & Pages** 开通子域，再返回重试。
3. 在编辑页把准备上线的稿件切为「公开」，需要撤下的稿件切回「草稿」。在概览中核对全站变更后确认发布。首次发布、更换目标或线上版本已被其他工具更新时，需要确认覆盖 Worker。
4. 发布成功后，Cairn 在内容目录记下各目标的最后一次回执，供下次计算变更和保护仍在线上使用的 R2 文件。

本机预览屏蔽 Umami 和 Artalk 请求，待上传的 R2 媒体由本机提供，正式产物保留公开地址。直传静态素材单文件上限 25 MiB，超限时换用小文件或使用 R2。

```powershell
npm run build
npm exec -- cf deploy ./site/dist --profile cairn --dry-run
```

命令行可用 `npm run studio -- publish plan` 查看清单，用 `npm run studio -- publish run` 在交互终端确认并发布。首次可加 `--worker my-cairn-site` 指定 Worker，多账号可用 `--account` 指定账号。

## 私有备份与换机恢复

用自己的 Git 或云盘备份内容目录。主题、工作稿和本机媒体都在这个目录；`.cairn/` 还包含个人偏好、发布记录与本机设置，其中的密钥须私下保管。

换机或重装恢复步骤：
1. 在新电脑安装 Node 24 LTS 与 Cairn 程序仓并执行 `npm ci && npm run build:studio`。
2. 恢复备份的内容目录，再从工作台打开该目录。
3. 重新运行 `npm run studio -- publish login` 连接 Cloudflare，并在工作台设置页补回 R2 密钥、翻译密钥或 Moerise 令牌。

## 旧站升级与无 AI 运行

- **V1 预发布版首页配置**：如果用过旧工作台编辑首页结构，在 Cairn 程序目录运行一次 `node scripts/migrate-home-layout.ts "D:\Sites\松间"`，把示例路径换成你的内容目录。脚本保留栏目顺序、条数和近况的显示状态。完成后可打开工作台或构建公开站。
- **内容目录**：文章、影集和单页使用 Page Bundle。每篇以 `index.md` 保存主稿及 YAML 元数据，英文译稿为同目录下的 `index.en.md`。正文中的站内媒体写作 `../../assets/<文件名>`。使用旧版 `meta.json`、`zh.md`、`en.md` 格式的内容目录，需要先转换 Markdown 和媒体元数据再打开。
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
- **R2**：在「设置」填写存储桶、公开媒体域名和访问凭据。发布时按文件哈希同步公开页面引用的已登记媒体。
- **Artalk、Umami**：在「设置」启用对应服务，并填写评论服务地址或统计网站标识。
- **英文翻译**：启用双语后，在「设置」接入兼容的翻译服务。
- **Moerise**：使用带 `notes:read` 的令牌，在动态页按标签手动导入。
