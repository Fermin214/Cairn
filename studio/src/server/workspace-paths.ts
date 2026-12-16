import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const exampleDirectory = fileURLToPath(new URL('../../../examples/content', import.meta.url));
export const isExampleWorkspace = (directory: string) => relative(exampleDirectory, directory) === '';
export const exampleWorkspaceHint = '先用 init 建站，或用 --dir 打开自己的站点';
