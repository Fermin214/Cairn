import { HeadBucketCommand } from '@aws-sdk/client-s3';
import { z } from 'zod';
import { artalkBaseUrl, artalkEnabled, countWords, siteSchema, umamiEnabled } from '@cairn/shared';
import type { Site } from '@cairn/shared';
import type { Entry, LocalSettings, Pulse } from '../contracts.ts';
import { fetchJson, StudioError } from './fs-utils.ts';
import { r2Connection, translationConnection } from './local-settings.ts';
import { r2Client } from './media.ts';
import { markdownBody } from './store.ts';

export const integrations = ['r2', 'moerise', 'translation', 'umami'] as const;
const base = (url: string) => url.replace(/\/+$/, '');

export function overviewStats(entries: Entry[], albumDates: Map<string, string>, now = new Date()) {
  const counts = new Map<string, number>();
  const currentMonth = now.toISOString().slice(0, 7);
  let words = 0;
  let missingEnglish = 0;
  for (const entry of entries) {
    if (entry.kind === 'articles') {
      if (!entry.data.title.en || !markdownBody(entry.body?.en ?? '').trim()) missingEnglish++;
      for (const file of Object.values(entry.body ?? {})) words += countWords(markdownBody(file));
    }
    const date = entry.kind === 'articles' || entry.kind === 'notes' ? entry.data.date
      : entry.kind === 'gallery' ? albumDates.get(entry.key) : undefined;
    const month = date?.slice(0, 7);
    if (month && month <= currentMonth) counts.set(month, (counts.get(month) ?? 0) + 1);
  }
  const firstMonth = [...counts.keys()].sort()[0];
  const months = firstMonth ? Array.from({ length: 36 }, (_, index) => {
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 35 + index, 1)).toISOString().slice(0, 7);
    return { month, count: counts.get(month) ?? 0 };
  }).filter(({ month }) => month >= firstMonth) : [];
  return { words, missingEnglish, months };
}

const metric = z.union([z.number(), z.object({ value: z.number() }).transform(value => value.value)]);
const stats = z.object({ visitors: metric, pageviews: metric });
const comments = z.object({ data: z.array(z.object({ nick: z.string(), content: z.string(), date: z.string(),
  is_pending: z.boolean().optional(), visible: z.boolean().optional() })) });

async function umamiStats(umami: Exclude<Site['umami'], { mode: 'disabled' }>, token: string | undefined, fetcher: typeof fetch) {
  if (!token) throw new StudioError(400, '请填写 Umami 网站标识和 API Token');
  const endpoint = umami.mode === 'cloud' ? 'https://api.umami.is/v1' : `${new URL(umami.scriptUrl).origin}/api`;
  const headers: Record<string, string> = umami.mode === 'cloud' ? { 'x-umami-api-key': token } : { Authorization: `Bearer ${token}` };
  const endAt = Date.now();
  const data = await fetchJson(`${endpoint}/websites/${umami.websiteId}/stats?startAt=${endAt - 7 * 86_400_000}&endAt=${endAt}`, {
    fetcher, service: 'Umami', timeout: 3000, init: { headers }, timeoutMessage: 'Umami 连接超时', invalidJson: 'Umami 未返回访问统计',
  });
  const result = stats.safeParse(data);
  if (!result.success) throw new StudioError(502, 'Umami 未返回访问统计');
  return { visitors: result.data.visitors, views: result.data.pageviews };
}

function plainText(html: string) {
  return html.replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

async function artalkComments(site: Site, fetcher: typeof fetch) {
  if (!artalkEnabled(site)) return;
  const query = new URLSearchParams({ site_name: site.artalk.site ?? site.name, limit: '3' });
  const data = await fetchJson(`${artalkBaseUrl(site.artalk.server)}/api/v2/stats/latest_comments?${query}`, {
    fetcher, service: 'Artalk', timeout: 3000,
  });
  return comments.parse(data).data.filter(item => !item.is_pending && item.visible !== false).slice(0, 3)
    .map(({ nick, date, content }) => ({ nick, date, excerpt: plainText(content).slice(0, 100) }));
}

export async function sitePulse(site: Site, config: LocalSettings, fetcher: typeof fetch): Promise<Pulse> {
  const [comments, umami] = await Promise.all([
    artalkComments(site, fetcher).catch(() => undefined),
    umamiEnabled(site) ? umamiStats(site.umami, config.umamiToken, fetcher).catch(() => undefined) : undefined,
  ]);
  return { comments, umami };
}

export async function testIntegration(service: typeof integrations[number], config: LocalSettings, umami: Site['umami'], fetcher: typeof fetch,
  makeR2 = r2Client) {
  if (service === 'r2') {
    const result = r2Connection.omit({ publicBaseUrl: true }).safeParse(config.r2);
    if (!result.success) throw new StudioError(400, '请填写 R2 账户、存储桶和密钥');
    const client = makeR2(result.data);
    try { await client.send(new HeadBucketCommand({ Bucket: result.data.bucket }), { abortSignal: AbortSignal.timeout(3000) }); }
    catch (error) { throw new StudioError(502, `R2：${(error as Error).message}`); }
    finally { client.destroy(); }
  } else if (service === 'moerise') {
    if (!config.moerise?.baseUrl || !config.moerise.token) throw new StudioError(400, '请填写 Moerise 服务地址和令牌');
    const invalidJson = 'Moerise 未返回动态列表';
    const result = await fetchJson<{ notes?: unknown } | null>(`${base(config.moerise.baseUrl)}/api/ext/v1/notes?state=NORMAL&page_size=1`, {
      fetcher, service: 'Moerise', timeout: 3000, timeoutMessage: 'Moerise 连接超时', invalidJson,
      init: { headers: { Authorization: `Bearer ${config.moerise.token}` } },
    });
    if (!Array.isArray(result?.notes)) throw new StudioError(502, invalidJson);
  } else if (service === 'translation') {
    const resultConfig = translationConnection.safeParse(config.translation);
    if (!resultConfig.success) throw new StudioError(400, '请填写翻译接口地址和模型');
    const { baseUrl, apiKey, model } = resultConfig.data;
    const invalidJson = '英文翻译服务未返回译文';
    const result = await fetchJson<{ choices?: { message?: { content?: string } }[] } | null>(`${base(baseUrl)}/chat/completions`, {
      fetcher, service: '英文翻译服务', timeout: 3000, timeoutMessage: '英文翻译服务 连接超时', invalidJson,
      init: {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Translate to English: 你好' }] }),
      },
    });
    if (!result?.choices?.[0]?.message?.content) throw new StudioError(502, invalidJson);
  } else {
    const result = siteSchema.shape.umami.safeParse(umami.mode === 'disabled' ? { ...umami, mode: umami.lastMode ?? 'cloud' } : umami);
    if (!result.success || result.data.mode === 'disabled') throw new StudioError(400, '请填写 Umami 网站标识和统计脚本地址');
    await umamiStats(result.data, config.umamiToken, fetcher);
  }
  return { message: '连接成功' };
}
