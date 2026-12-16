import { locales, localize, type Site } from './schemas.ts';

export const artalkBaseUrl = (server: string) => server.replace(/\/(?:api\/?)?$/, '');

export function introDescription({ signature, description }: Pick<Site, 'signature' | 'description'>): Site['description'] {
  if (!signature?.zh && !signature?.en) return description;
  const merged: Site['description'] = {};
  for (const locale of locales) {
    merged[locale] = [`**${localize(signature, locale)}**`, localize(description, locale)].filter(Boolean).join('\n');
  }
  return merged;
}

const introToken = /(?<!\*)\*\*([^*]+)\*\*(?!\*)|(?<!~)~~([^~]+)~~(?!~)|\[([^\[\]]+)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)\)/g;
const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const introParagraphs = (text: string) => text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);

export function parseIntroMarkdown(text: string) {
  const paragraphs = introParagraphs(text);
  let rich = paragraphs.length > 1;
  const html = paragraphs.map(line => {
    let offset = 0;
    let content = '';
    for (const token of line.matchAll(introToken)) {
      const [raw, bold, deleted, label, url] = token;
      content += escapeHtml(line.slice(offset, token.index));
      offset = token.index + raw.length;
      if (bold) {
        rich = true;
        content += `<strong>${escapeHtml(bold)}</strong>`;
      } else if (deleted) content += `<del>${escapeHtml(deleted)}</del>`;
      else {
        const safe = /^\/(?![/\\])[^\\\u0000-\u001f\u007f]*$/.test(url)
          || (/^(?:https?:\/\/|mailto:)/i.test(url) && URL.canParse(url));
        content += safe ? `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>` : escapeHtml(raw);
      }
    }
    return `<p>${content}${escapeHtml(line.slice(offset))}</p>`;
  }).join('');
  return { html, singleLine: paragraphs.length > 0 && !rich, rich };
}

export function stripIntroMarkdown(text: string) {
  return introParagraphs(text).map(line => line.replace(introToken,
    (_raw, bold, deleted, label) => bold ?? deleted ?? label)).join(' ');
}

export function signalParts(text: string) {
  return text.split(/(《[^》\n]+》|\*\*[^*\n]+\*\*)/g).map((part, index) => ({
    text: index % 2 && part.startsWith('**') ? part.slice(2, -2) : part,
    emphasis: index % 2 === 1,
  }));
}
