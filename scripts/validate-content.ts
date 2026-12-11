import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadContent, repositoryRoot } from '@cairn/shared';

const envFile = join(repositoryRoot, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

try {
  const { articles, games, gallery, media } = loadContent(undefined, { includeDrafts: false });
  console.log(`Content valid: ${articles.length} articles, ${games.length} games, ${gallery.length} albums, ${media.length} media.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
