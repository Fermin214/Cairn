---
title: 为什么我重新搭了自己的个人网站：从零散脚本到 Cairn
subtitle: 一次关于工具克制、内容主权与代码美学的折腾记录。
description: 把静态生成、双语内容模型、1080p 录屏压缩与无框纸面排版收进一套能长期维护的个人系统。
date: 2026-12-06
category: building
status: published
---

## 一、把散落的写作、游戏与画面收进同一块地方

过去几年，我的长文章放在博客里，游戏记录散在表格和社交平台，截图和胶片样片又躺在不同的网盘目录。每次想回看某一年自己写了什么、玩过什么，都要在四五个工具之间来回翻找。

重搭 Cairn 时，我给自己定了一个简单的原则：所有内容都以纯文本 Markdown 与本地媒体为真源，构建输出纯静态站点，不依赖任何昂贵的托管数据库。

## 二、加载双语内容

`essay`、`game` 和 `building` 三类文章共享一条时间轴，游戏玩后感可显示封面缩略图。构建与本机预览都使用同一套 Astro 页面。文章详情页先按访问语言挑选正文，缺少译文时显示现有原稿，再把 Markdown 渲染成 HTML。

```ts title="site/src/views/Reading.astro"
import { resolveTranslation } from '@cairn/shared';
import { renderMarkdown } from '../lib/markdown.ts';

const { body, locale: bodyLocale, fallback } = resolveTranslation(post.body, locale);
const { code, metadata: { headings } } = await renderMarkdown(body, bodyLocale);
```

## 三、克制的交互，与可长久陪伴的纸感

代码高亮块沿用了暖米白与松青的纸面色板，相册里把游戏视频压缩到 1080p MP4 与照片并置，评论与留言板则由 Cloudflare D1 支撑。折腾的终点不是堆功能，而是让它安静地退到内容背后。
