import { isGameEmbedParagraph, markdownDefinitions, missingImageName, parseMarkdown } from '@cairn/shared/markdown';
import { gfmToMarkdown } from 'mdast-util-gfm';
import { toMarkdown } from 'mdast-util-to-markdown';
import type { PhrasingContent, RootContent, TableCell, TableRow } from 'mdast';
import type { JSONContent } from '@tiptap/react';

type Mark = NonNullable<JSONContent['marks']>[number];
const marks = { strong: 'bold', emphasis: 'italic', delete: 'strike', link: 'link' } as const;

function inline(nodes: PhrasingContent[], styles: Mark[] = []): JSONContent[] | undefined {
  const result: JSONContent[] = [];
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'inlineCode') {
      if (node.type === 'inlineCode' && styles.length) return;
      if (node.value) result.push({ type: 'text', text: node.value,
        marks: node.type === 'inlineCode' ? [{ type: 'code' }] : styles });
    } else if (node.type === 'break' && !styles.length) result.push({ type: 'hardBreak' });
    else if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete' || node.type === 'link') {
      const attrs = node.type === 'link' ? { href: node.url, title: node.title ?? null } : undefined;
      const mark = marks[node.type];
      if (styles.some(style => style.type === mark)) return;
      const children = inline(node.children, [...styles, { type: mark, attrs }]);
      if (!children?.length) return;
      result.push(...children);
    } else return;
  }
  return result;
}

function paragraph(nodes: PhrasingContent[]) {
  const content = inline(nodes);
  if (content) return { type: 'paragraph', content };
}

function mediaParagraph(nodes: PhrasingContent[]) {
  const result: JSONContent[] = [];
  let index = 0;
  while (index < nodes.length) {
    const current = nodes[index];
    if (current.type === 'text' && /^[\r\n\t ]+$/.test(current.value)) { index++; continue; }
    const image = nodes[index];
    if (image.type !== 'image') return;
    const attrs: { src: string; alt: string; caption?: string | null; captionStyle: 'title' | 'emphasis' } =
      { src: image.url, alt: image.alt ?? '', caption: image.title, captionStyle: 'title' };
    index++;
    const separator = nodes[index];
    if (separator?.type === 'break' || (separator?.type === 'text' && /^[\r\n\t ]+$/.test(separator.value) && /\r?\n/.test(separator.value))) {
      const emphasis = nodes[index + 1];
      if (emphasis?.type === 'emphasis' && emphasis.children.every(child => child.type === 'text') && emphasis.children.map(child => child.value).join('').trim()) {
        if (image.title) return;
        attrs.caption = emphasis.children.map(child => child.type === 'text' ? child.value : '').join('');
        attrs.captionStyle = 'emphasis';
        index += 2;
      } else index++;
    }
    result.push({ type: missingImageName(image.url) ? 'missingImage' : 'mediaFigure', attrs: { ...attrs, compactBefore: result.length > 0 } });
  }
  return result.length ? result : undefined;
}

export function markdownToEditor(source: string): JSONContent {
  const tree = parseMarkdown(source);
  const definitions = markdownDefinitions(tree);
  const raw = (node: RootContent) => source.slice(node.position!.start.offset, node.position!.end.offset);

  function convert(node: RootContent, nested = false): JSONContent | undefined {
    switch (node.type) {
      case 'paragraph': {
        const game = isGameEmbedParagraph(node, definitions);
        if (game) {
          const markdown = raw(node);
          if (nested && markdown.includes('\n')) return;
          return { type: 'gameEmbed', attrs: { ...game, source: markdown } };
        }
        const media = mediaParagraph(node.children);
        if (media) return media;
        const [image] = node.children;
        if (node.children.length === 1 && image.type === 'image') {
          return { type: missingImageName(image.url) ? 'missingImage' : 'mediaFigure',
            attrs: { src: image.url, alt: image.alt ?? '', caption: image.title } };
        }
        const block = paragraph(node.children);
        if (block && !isGameEmbedParagraph({ type: 'paragraph', children: phrasing(block.content) }, definitions)) return block;
        return;
      }
      case 'heading': {
        const content = inline(node.children);
        if (content) return { type: 'heading', attrs: { level: node.depth }, content };
        return;
      }
      case 'thematicBreak': return { type: 'horizontalRule' };
      case 'code': return { type: 'codeBlock', attrs: { language: node.lang, meta: node.meta },
        content: node.value ? [{ type: 'text', text: node.value }] : [] };
      case 'blockquote': {
        const content = node.children.map(child => convert(child, true));
        if (content.length && content.every(child => child !== undefined)) return { type: 'blockquote', content };
        return;
      }
      case 'list': {
        const content: JSONContent[] = [];
        for (const item of node.children) {
          if (item.checked != null) return;
          const blocks = item.children.map(child => convert(child, true));
          if (blocks[0]?.type !== 'paragraph' || !blocks.every(block => block !== undefined)) return;
          content.push({ type: 'listItem', attrs: { spread: item.spread }, content: blocks });
        }
        return { type: node.ordered ? 'orderedList' : 'bulletList', attrs: { start: node.start, spread: node.spread }, content };
      }
      case 'table': {
        const content: JSONContent[] = [];
        const columns = node.children[0].children.length;
        for (const [row, item] of node.children.entries()) {
          if (item.children.length > columns) return;
          const cells: JSONContent[] = [];
          for (let column = 0; column < columns; column++) {
            const cell = paragraph(item.children[column]?.children ?? []);
            if (!cell) return;
            cells.push({ type: row ? 'tableCell' : 'tableHeader', attrs: { align: node.align?.[column] ?? null }, content: [cell] });
          }
          content.push({ type: 'tableRow', content: cells });
        }
        return { type: 'table', content };
      }
    }
  }

  return { type: 'doc', content: tree.children.length ? tree.children.flatMap(node => {
    const converted = convert(node);
    return converted ?? { type: 'rawMarkdown', content: [{ type: 'text', text: raw(node) }] };
  }) : [{ type: 'paragraph' }] };
}

function phrasing(nodes: JSONContent[]): PhrasingContent[] {
  const result: PhrasingContent[] = [];
  let active: Mark[] = [];
  const levels = [result];
  for (const node of nodes) {
    const styles = node.marks ?? [];
    const code = styles.some(mark => mark.type === 'code');
    const next = styles.filter(mark => mark.type !== 'code').sort((left, right) => Number(right.type === 'link') - Number(left.type === 'link'));
    let depth = 0;
    while (depth < next.length && JSON.stringify(active[depth]) === JSON.stringify(next[depth])) depth++;
    levels.length = depth + 1;
    for (const mark of next.slice(depth)) {
      const children: PhrasingContent[] = [];
      const type = mark.type === 'bold' ? 'strong' : mark.type === 'italic' ? 'emphasis' : mark.type === 'strike' ? 'delete' : 'link';
      levels.at(-1)!.push(type === 'link' ? { type, url: mark.attrs!.href, title: mark.attrs!.title, children } : { type, children });
      levels.push(children);
    }
    active = next;
    const level = levels.at(-1)!;
    const previous = level.at(-1);
    const type = code ? 'inlineCode' : 'text';
    if (node.type === 'hardBreak') level.push({ type: 'break' });
    else if (previous?.type === type) previous.value += node.text ?? '';
    else level.push({ type, value: node.text ?? '' });
  }
  return result;
}

function blocks(nodes: JSONContent[]): RootContent[] {
  return nodes.flatMap((node): RootContent[] => {
    const attrs = node.attrs ?? {};
    const content = node.content ?? [];
    switch (node.type) {
      case 'paragraph': return content.length ? [{ type: 'paragraph', children: phrasing(content) }] : [];
      case 'heading': return [{ type: 'heading', depth: attrs.level, children: phrasing(content) }];
      case 'horizontalRule': return [{ type: 'thematicBreak' }];
      case 'blockquote': return [{ type: 'blockquote', children: blocks(content) as Extract<RootContent, { type: 'blockquote' }>['children'] }];
      case 'codeBlock': return [{ type: 'code', lang: attrs.language, meta: attrs.meta, value: content.map(child => child.text).join('') }];
      case 'orderedList':
      case 'bulletList': return [{ type: 'list', ordered: node.type === 'orderedList', start: attrs.start, spread: attrs.spread,
        children: content.map(item => ({ type: 'listItem', spread: item.attrs?.spread,
          children: blocks(item.content ?? []) as Extract<RootContent, { type: 'listItem' }>['children'] })) }];
      case 'table': return [{ type: 'table', align: content[0].content!.map(cell => cell.attrs?.align ?? null),
        children: content.map((row): TableRow => ({ type: 'tableRow', children: row.content!.map((cell): TableCell => ({
          type: 'tableCell', children: phrasing(cell.content?.[0]?.content ?? []),
        })) })) }];
      case 'mediaFigure':
      case 'missingImage': {
        if (!attrs.src) return [];
        const image = { type: 'image' as const, url: attrs.src, alt: attrs.alt, title: attrs.captionStyle === 'title' ? attrs.caption : null };
        return attrs.captionStyle === 'emphasis' && attrs.caption?.trim()
          ? [{ type: 'paragraph', children: [image, { type: 'text', value: '\n' }, { type: 'emphasis', children: [{ type: 'text', value: attrs.caption }] }] }]
          : [{ type: 'paragraph', children: [image] }];
      }
      case 'gameEmbed': return [{ type: 'html', value: attrs.source }];
      case 'rawMarkdown': return [{ type: 'html', value: content.map(child => child.text).join('') }];
      default: throw new Error(`无法保存编辑器节点：${node.type}`);
    }
  });
}

export function editorToMarkdown(document: JSONContent) {
  const children: RootContent[] = [];
  let media: JSONContent[] = [];
  const flushMedia = () => {
    if (!media.length) return;
    const content = media.flatMap((node, index) => {
      const attrs = node.attrs ?? {};
      const image = { type: 'image' as const, url: attrs.src, alt: attrs.alt, title: attrs.captionStyle === 'title' ? attrs.caption : null };
      const caption = attrs.captionStyle === 'emphasis' && attrs.caption?.trim()
        ? [{ type: 'text' as const, value: '\n' }, { type: 'emphasis' as const, children: [{ type: 'text' as const, value: attrs.caption }] }]
        : [];
      return [...(index ? [{ type: 'text' as const, value: '\n' }] : []), image, ...caption];
    });
    children.push({ type: 'paragraph', children: content });
    media = [];
  };
  for (const node of document.content ?? []) {
    if (node.type === 'mediaFigure' || node.type === 'missingImage') {
      if (media.length && !node.attrs?.compactBefore) flushMedia();
      media.push(node);
    }
    else { flushMedia(); children.push(...blocks([node])); }
  }
  flushMedia();
  return toMarkdown({ type: 'root', children }, { extensions: [gfmToMarkdown({ tablePipeAlign: false })], fences: true });
}
