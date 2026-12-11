# Cairn 部署与建站指南

这份指南默认不需要写代码，按步骤执行即可在本地跑起工作台，并将网站免费发布到 Cloudflare（也适合直接交由 AI 编程助手照此配置）。

---

## 先弄清一个概念：两个分开的文件夹

使用 Cairn 时，电脑上会有两个互不干扰的文件夹：

1. **`Cairn`（程序文件夹）**：存放网站模板和写作工作台，从 GitHub 拉下来装一次即可，以后更新程序直接拉新版。
2. **你的「内容文件夹」**：专门存放你写的文章、照片、游戏记录和站点配置。它对应你自己 GitHub 里的一个**私有仓库**，只属于你，跟公开代码彻底分开。

日常写作的流程非常简单：在自己电脑敲 `cairn` → 写文章/发照片 → 点「发布」→ GitHub 自动把最新网站构建并更新到 Cloudflare（约 30 秒生效）。

---

## 环境要求

- **Node.js 24+**（[nodejs.org](https://nodejs.org/)）
- **Git**（[git-scm.com](https://git-scm.com/)）
- **FFmpeg（可选）**：仅在相册需要上传短视频时安装，Windows 可直接运行 `winget install Gyan.FFmpeg`（安装后重开终端生效）。

---

## 第 1 步：把 Cairn 工作台装到电脑上

打开 Windows PowerShell，选一个你习惯放软件代码的目录（比如 `D:\Apps`），依次运行：

```powershell
git clone https://github.com/Fermin214/Cairn.git
cd Cairn
npm install
npm link
```

> 安装结束如看到 `vulnerabilities` 提示直接忽略即可，**不要**执行 `npm audit fix --force`（会强行降级核心依赖）。

装完之后，以后无论你在哪个文件夹打开 PowerShell，直接输入一个词回车就能启动工作台并自动弹开浏览器：

```powershell
cairn
```

---

## 第 2 步：建立你的私有内容仓库

1. 在 [GitHub](https://github.com/) 新建一个 **Private（私有）空仓库**（例如 `my-site-content`，不要勾选 README 或其他初始化文件）。
2. 在 PowerShell 里把这个空仓库克隆到本地（替换为你的仓库地址）：
   ```powershell
   git clone https://github.com/你的用户名/my-site-content.git
   ```
3. 运行 `cairn` 打开工作台，点概览顶部的 **「选择内容文件夹」**：
   - 选中刚克隆到本地的 `my-site-content` 文件夹；
   - 填写站点名称、域名，选择是否启用中英双语；
   - 点 **「保存并切换」**，工作台会自动初始化文章、游戏、相册、动态等目录。

现在就可以开始写第一篇文章、点左下角 **「本地预览」** 查看效果了。

---

## 第 3 步：连上 Cloudflare 免费上线

以后你在本地工作台点「发布」，内容会自动推到你的 GitHub 私有仓库；下面配一个自动部署脚本，让 GitHub 每次收到新内容后自动帮你更新线上网站。

### 3.1 获取 Cloudflare 两个凭据

登录 [Cloudflare 控制台](https://dash.cloudflare.com/)（免费账号即可）：

1. **拿 Account ID**：点左侧 **Workers & Pages**，页面右侧栏直接复制 **Account ID**。
2. **建 API Token**：点右上角头像 → **My Profile → API Tokens → Create Token**，选 **Edit Cloudflare Workers** 模板，点到底部生成并复制这串令牌。

### 3.2 把两个凭据填进你的私有内容仓库

打开你在 GitHub 上的私有内容仓库（`my-site-content`）：

- 依次点击 **Settings → Secrets and variables → Actions → New repository secret**，新建两条：
  - Name 填 `CLOUDFLARE_ACCOUNT_ID`，Value 填刚才复制的 Account ID；
  - Name 填 `CLOUDFLARE_API_TOKEN`，Value 填刚才复制的 API Token。

### 3.3 放入自动部署文件

在你的内容文件夹里新建路径 `.github/workflows/deploy.yml`，把下面内容原样复制进去（**仅把最后一行的 `my-cairn-site` 改成你想要的站点英文名**）：

```yaml
name: Deploy Cairn Site

on:
  push:
    branches: [main]
  workflow_dispatch:

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout content
        uses: actions/checkout@v4
        with:
          path: content

      - name: Checkout Cairn
        uses: actions/checkout@v4
        with:
          repository: Fermin214/Cairn
          path: cairn

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '24'
          cache: npm
          cache-dependency-path: cairn/package-lock.json

      - name: Install and build
        working-directory: cairn
        env:
          CAIRN_CONTENT_DIR: ${{ github.workspace }}/content
        run: |
          npm ci
          npm run build

      - name: Deploy to Cloudflare Workers
        uses: cloudflare/wrangler-action@v3
        with:
          apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          accountId: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          workingDirectory: cairn
          command: deploy --name my-cairn-site
```

保存后回到工作台点右上角 **「发布」**。等约 30 秒，在 GitHub 仓库的 **Actions** 页看到绿勾，你的网站就已经上线了。

### 3.4 绑定你自己的域名

去 Cloudflare 控制台 → **Workers & Pages** → 点开你刚部署的 `my-cairn-site` → **Settings → Domains & Routes → Add → Custom domain**，填入你的域名即可自动配好 HTTPS 证书。

---

## 第 4 步：可选配置（全都在工作台「设置」里完成）

以下能力按需开启，不配置完全不影响网站运行：

- **Obsidian 导入**：在设置最底部「本机路径 → Obsidian 仓库目录」选一次你的笔记库文件夹。之后在文章页点「导入」选单个 `.md` 文件，文章里的本地图片会自动找齐并压缩入库。
- **Cloudflare R2（图床托管，推荐图片较多时开启）**：在 Cloudflare 建一个 R2 公开存储桶并绑好域名，在设置里开启 R2 填入账户 ID、存储桶名、Access Key 与公开域名。发布时新图片会自动上传 R2 并清理本地暂存，让私有内容仓库长期保持轻巧。
- **Artalk（文章评论与关于页留言板）**：填入你的自托管 Artalk 服务地址与站点名；后台地址选填，填了可在概览一键直达。
- **Umami（访问统计）**：支持 Umami Cloud 与自建版。填入网站标识即可开始统计；填上 API Key（Cloud）或访问令牌（自建）后，概览页会显示近 7 天访客与浏览量。
- **英文翻译服务**：启用双语时，填入任意 OpenAI 兼容接口（地址、密钥、模型名），在写作页切到「EN」或「对照」即可一键辅助翻译正文。
- **[Moerise](https://moerise.hifermin.com) 导入**（我做的另一个开源笔记工具）：在 Moerise 后台创建一个只读令牌（`notes:read`）填进设置，之后在「动态 → 从 Moerise 导入」即可按标签筛选拉取想法。

---

## 以后如何升级 Cairn

你的内容和程序是分开的，升级 Cairn 只需进入最初的 `Cairn` 程序文件夹跑两行：

```powershell
git pull
npm install
```

重新运行 `cairn` 即可使用新版工作台；线上网站会在下次发布时自动用最新版 Cairn 构建。
