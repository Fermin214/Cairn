import { HeadBucketCommand } from '@aws-sdk/client-s3';
import { z } from 'zod';
import { artalkBaseUrl } from '@cairn/shared';
import type { Site } from '@cairn/shared';
import type { Entry, LocalSettings, Pulse } from '../contracts.ts';
import { StudioError } from './fs-utils.ts';
import { r2Client } from './media.ts';
import { markdownBody } from './store.ts';

export const integrations = ['r2', 'moerise', 'translation', 'umami'] as const;
const timeout = () => AbortSignal.timeout(3000);
const base = (url: string) => url.replace(/\/+$/, '');

export function overviewStats(entries: Entry[], albumDates: Map<string, string>, now = new Date()) {
  const counts = new Map<string, number>();
  const currentMonth = now.toISOString().slice(0, 7);
  let words = 0;
  let missingEnglish = 0;
  for (const entry of entries) {
    if (entry.kind === 'articles') {
      if (!entry.data.title.en || !markdownBody(entry.body?.en ?? '').trim()) missingEnglish++;
      for (const file of Object.values(entry.body ?? {})) {
        const text = markdownBody(file).replace(/```[\s\S]*?```|!?\[[^\]]*\]\([^)]*\)/g, match =>
          match.startsWith('[') ? match.slice(1, match.indexOf(']')) : '');
        words += (text.match(/\p{Script=Han}|[a-z]+(?:['’-][a-z]+)*/giu) ?? []).length;
      }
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

async function request(fetcher: typeof fetch, url: string, service: string, init?: RequestInit) {
  const response = await fetcher(url, { ...init, signal: timeout() }).catch(error => {
    throw new StudioError(502, error.name === 'TimeoutError' ? `${service} 连接超时` : `无法连接 ${service}`);
  });
  if (!response.ok) throw new StudioError(502, `${service} 返回 HTTP ${response.status}`);
  return response;
}

async function umamiStats(umami: Site['umami'], token: string | undefined, fetcher: typeof fetch) {
  if (umami.mode === 'disabled' || !token) throw new StudioError(400, '请填写 Umami 网站标识和 API Token');
  const endpoint = umami.mode === 'cloud' ? 'https://api.umami.is/v1' : `${new URL(umami.scriptUrl).origin}/api`;
  const headers: Record<string, string> = umami.mode === 'cloud' ? { 'x-umami-api-key': token } : { Authorization: `Bearer ${token}` };
  const endAt = Date.now();
  const response = await request(fetcher, `${endpoint}/websites/${umami.websiteId}/stats?startAt=${endAt - 7 * 86_400_000}&endAt=${endAt}`,
    'Umami', { headers });
  const result = stats.safeParse(await response.json().catch(() => null));
  if (!result.success) throw new StudioError(502, 'Umami 未返回访问统计');
  return { visitors: result.data.visitors, views: result.data.pageviews };
}

function plainText(html: string) {
  return html.replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

async function artalkComments(site: Site, fetcher: typeof fetch) {
  if (!site.artalk?.server) return;
  const query = new URLSearchParams({ site_name: site.artalk.site ?? site.name, limit: '3' });
  const response = await request(fetcher, `${artalkBaseUrl(site.artalk.server)}/api/v2/stats/latest_comments?${query}`, 'Artalk');
  return comments.parse(await response.json()).data.filter(item => !item.is_pending && item.visible !== false).slice(0, 3)
    .map(({ nick, date, content }) => ({ nick, date, excerpt: plainText(content).slice(0, 100) }));
}

export async function sitePulse(site: Site, config: LocalSettings, fetcher: typeof fetch): Promise<Pulse> {
  const [comments, umami] = await Promise.all([
    artalkComments(site, fetcher).catch(() => undefined), umamiStats(site.umami, config.umamiToken, fetcher).catch(() => undefined),
  ]);
  return { comments, umami };
}

export async function testIntegration(service: typeof integrations[number], config: LocalSettings, umami: Site['umami'], fetcher: typeof fetch,
  makeR2 = r2Client) {
  if (service === 'r2') {
    if (!config.r2) throw new StudioError(400, '请填写 R2 连接信息');
    const client = makeR2(config.r2);
    try { await client.send(new HeadBucketCommand({ Bucket: config.r2.bucket }), { abortSignal: timeout() }); }
    catch (error) { throw new StudioError(502, `R2：${(error as Error).message}`); }
    finally { client.destroy(); }
  } else if (service === 'moerise') {
    if (!config.moerise?.enabled) throw new StudioError(400, '请启用并填写 Moerise 连接信息');
    const response = await request(fetcher, `${base(config.moerise.baseUrl)}/api/ext/v1/notes?state=NORMAL&page_size=1`, 'Moerise',
      { headers: { Authorization: `Bearer ${config.moerise.token}` } });
    if (!Array.isArray((await response.json().catch(() => null))?.notes)) throw new StudioError(502, 'Moerise 未返回动态列表');
  } else if (service === 'translation') {
    if (!config.translation) throw new StudioError(400, '请填写英文翻译服务连接信息');
    const { baseUrl, apiKey, model } = config.translation;
    const response = await request(fetcher, `${base(baseUrl)}/chat/completions`, '英文翻译服务', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Translate to English: 你好' }] }),
    });
    if (!(await response.json().catch(() => null))?.choices?.[0]?.message?.content) throw new StudioError(502, '英文翻译服务未返回译文');
  } else await umamiStats(umami, config.umamiToken, fetcher);
  return { message: '连接成功' };
}
