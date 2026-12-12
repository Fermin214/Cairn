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

部署使用锁文件中的 Wrangler 4。仓库的 `wrangler.jsonc` 指向 `site/dist`，包含结尾斜杠与 `404.html` 的设置。Cloudflare 官方 Wrangler 支持范围包含 Windows 11。Windows 10 的工作台可继续本机写作，静态部署可走下文的 Actions。

1. 在程序目录登录 Cloudflare 时运行 `npm exec -- wrangler login`，在浏览器确认账号。首次使用 `workers.dev` 时，先在 Cloudflare 账户中选定子域。
2. 选定专用 Worker 名称和最终网址。已有同名 Worker 时先核对归属。
3. 运行 `npm run studio -- publish prepare --worker my-cairn-site --account-id 账户ID --url https://my-cairn-site.example.workers.dev`。打开返回的访客网址，核对首页、详情、语言切换、订阅和 404。候选以站内标为已发布的内容为起点，也接受 `--select` 指定要加入候选的文章或影集。`omittedNowLinks` 列出访客版省略的草稿链接。
4. 用 `npm run studio -- publish apply 候选ID --dry-run` 做本机部署演练。终端会列出目标、网址和页面，作者输入完整候选 ID 后运行 Wrangler 演练。演练可省略账户 ID 和 Cloudflare 登录。
5. 用 `npm run studio -- publish apply 候选ID` 直发到已确认的测试 Worker。作者再次输入完整候选 ID 后，Wrangler 会使用访客版的同一份静态产物，并返回版本 ID 和部署地址。打开返回的地址核对首页和文章详情。

访客预览会屏蔽本机对 Umami 和 Artalk 的请求。静态素材单文件上限 25 MiB，超限时换用小文件或 R2。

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
          node-version: '24'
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
        run: npm exec -- wrangler deploy --config wrangler.jsonc --name my-cairn-site
```

确认站点 `site.json` 中的 `url` 对应最终访问地址，并把要上线的稿件设为已发布。从 Actions 页选择要部署的分支手动运行工作流，或把核对过的站点内容提交到 `publish` 分支。以此次 Actions 的部署成功结果和访客页面为准。已有 Studio 的同步发布功能仍负责媒体和内容仓同步。

绑定域名时打开 **Workers & Pages → 目标 Worker → Settings → Domains & Routes → Add → Custom domain**。绑定后更新 `site.json` 的网址并重新部署，使网页、订阅和 Sitemap 使用一致的链接。

## Windows 比对 Wrangler 与 cf

在程序目录构建示例站后运行 `node scripts/cf-static-probe.ts`。也可用 `--assets` 指向已准备的候选 `dist`。脚本把同一份静态产物放入独立的测试目录，并生成锁定工具版本的 `cloudflare.config.ts` 和 `wrangler.config.ts`。在脚本返回的目录运行下面两条命令。

```powershell
npm install
npm exec -- cf deploy --dry-run
```

用 `npm exec -- cf auth login` 测试独立的浏览器登录。登录后，在单独指定的测试 Worker 上比较纯静态部署、`workers.dev`、带斜杠的详情、404、域名和路由，使用原站的 R2 媒体链接核对访客加载。`cf deploy --prebuilt` 用来核对已生成的 Build Output 能否复用。验证完成后删除生成的探针目录。Cairn 正常构建和 CI 统一使用 Wrangler。

## 可选服务

- **Obsidian**：在「设置 → 本机路径」选择笔记库，文章页的「导入」会将单篇 Markdown 和可解析的图片复制到站点。
- **R2**：在「设置」填写存储桶、公开媒体域名和访问凭据，使用已有 Studio 同步发布时上传引用媒体。
- **Artalk、Umami**：在「设置」启用对应服务，并填写评论服务地址或统计网站标识。
- **英文翻译**：启用双语后，在「设置」接入兼容的翻译服务。
- **Moerise**：使用带 `notes:read` 的令牌，在动态页按标签手动导入。
