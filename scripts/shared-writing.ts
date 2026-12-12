import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { sharedWriting } from '../studio/src/server/shared-writing.ts';
import { ContentStore } from '../studio/src/server/store.ts';
import { identifier } from '../studio/src/server/fs-utils.ts';

const text = z.string().min(1);
const { values, positionals: [action, source] } = parseArgs({ allowPositionals: true, options: {
  vault: { type: 'string' }, subdir: { type: 'string' }, attachments: { type: 'string' }, site: { type: 'string' },
  revision: { type: 'string' }, body: { type: 'string' }, output: { type: 'string' }, article: { type: 'string' }, locale: { type: 'string' },
} });
try {
  const writing = sharedWriting(values.vault ? { kind: 'vault', vault: values.vault, subdirectory: text.parse(values.subdir), attachments: values.attachments }
    : { kind: 'site', directory: resolve(text.parse(values.site)) });
  const file = text.parse(source);
  const result = action === 'read' ? writing.read(file)
    : action === 'save' ? { revision: writing.save(file, text.parse(values.revision), readFileSync(text.parse(values.body), 'utf8')) }
      : action === 'project' ? await writing.project({ source: file, articleId: identifier.parse(values.article), locale: z.enum(['zh', 'en']).parse(values.locale ?? 'zh') },
        new ContentStore(resolve(text.parse(values.output)))) : undefined;
  if (!result) throw new Error('请选择 read、save 或 project');
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
