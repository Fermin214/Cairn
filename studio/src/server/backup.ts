import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from 'yaml';
import { simpleGit } from 'simple-git';
import { contentAssetPath } from '@cairn/shared';
import { collections, writingPages } from '../contracts.ts';
import { readJson, StudioError, writeJson } from './fs-utils.ts';
import { privateDirectory } from './local-settings.ts';
import { confirmedBackupPreferences, preferencesFile } from './preferences.ts';
import { backupMediaKeys, publicationStatus, receiptSchema, recordBackupMedia, recordReceipt, snapshotPath } from './publication-state.ts';
import { originFiles } from './migration.ts';
import { restoreWritingSources, syncWriting } from './writing-sources.ts';
import { MediaLibrary } from './media.ts';
import { ContentStore } from './store.ts';

export const backupBranch = 'cairn-backup';
const backupStatusFile = '.cairn/backup-status.json';
export type BackupStatus = { remote: string; at?: string; error?: string };
export function backupStatus(store: ContentStore): BackupStatus | undefined {
  const path = store.path(backupStatusFile);
  return existsSync(path) ? readJson(path) as BackupStatus : undefined;
}
export const backupRemote = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\.git)?$/i;

export function blocksBackup(workflow: string) {
  const triggers = parse(workflow)?.on;
  if (triggers === 'push' || Array.isArray(triggers) && triggers.includes('push')) return true;
  if (!triggers || typeof triggers !== 'object' || !Object.hasOwn(triggers, 'push')) return false;
  const push = triggers.push;
  if (push?.branches) {
    let included = false;
    for (const rule of push.branches as string[]) {
      const negative = rule.startsWith('!');
      if (matches(negative ? rule.slice(1) : rule)) included = !negative;
    }
    return included;
  }
  return !(push?.['branches-ignore'] as string[] | undefined)?.some(matches);
}
function matches(glob: string) { return new RegExp(`^${glob.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(backupBranch); }

export function backupFiles(store: ContentStore) {
  const paths = [...originFiles(store), 'site.json', 'now.json', 'redirects.json', 'theme.json', 'theme.css', '.cairn/theme-history.json'];
  if (confirmedBackupPreferences(store)) paths.push(preferencesFile);
  for (const page of writingPages) paths.push(...store.files(page, 'index'));
  for (const kind of collections) for (const entry of store.list(kind)) {
    paths.push(...store.files(kind, entry.key));
    if (entry.kind === 'media' && 'file' in entry.data) {
      const { file } = entry.data;
      paths.push(relative(store.root, contentAssetPath(store.root, file, entry.data.status === 'draft')).split(sep).join('/'));
    }
  }
  return [...new Set(paths)].filter(path => existsSync(store.path(path)));
}

function copyPaths(source: ContentStore, target: ContentStore) {
  const confirmedPrefs = confirmedBackupPreferences(source);
  for (const path of backupFiles(source)) {
    mkdirSync(dirname(target.path(path)), { recursive: true });
    if (path === preferencesFile && confirmedPrefs) writeFileSync(target.path(path), confirmedPrefs);
    else cpSync(source.path(path), target.path(path));
  }
}

function externalMedia(store: ContentStore) {
  return store.list('media').flatMap(({ data }) => 'url' in data ? [data] : []);
}

export async function createBackup(store: ContentStore, remote: string) {
  if (!backupRemote.test(remote)) throw new StudioError(400, '请填写私人 GitHub 仓库的 HTTPS 地址');
  privateDirectory(store.root);
  await syncWriting(new MediaLibrary(store, false));
  const location = mkdtempSync(join(tmpdir(), 'cairn-backup-'));
  const target = new ContentStore(location);
  const git = simpleGit(location);
  try {
    const repo = new URL(remote).pathname.replace(/^\//, '').replace(/\.git$/i, '');
    const { stdout } = await import('./media.ts').then(({ runFile }) => runFile('gh', ['api', `repos/${repo}`, '--jq', '.private']));
    if (stdout.trim() !== 'true') throw new StudioError(400, '请选择 GitHub 私人仓库');
    await git.init();
    await git.addRemote('origin', remote);
    await git.fetch('origin');
    const branches = (await git.raw(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'])).trim().split('\n').filter(Boolean);
    for (const branch of branches.filter(branch => !branch.endsWith('/HEAD'))) {
      const paths = (await git.raw(['ls-tree', '-r', '--name-only', branch, '--', '.github/workflows'])).trim().split('\n').filter(path => /\.ya?ml$/i.test(path));
      for (const path of paths) if (blocksBackup(await git.show([`${branch}:${path}`]))) {
        throw new StudioError(409, `旧工作流 ${path} 会在备份分支推送时运行。请将它限制到发布分支，再重试备份。`);
      }
    }
    if (branches.includes(`refs/remotes/origin/${backupBranch}`)) {
      await git.checkout(['-b', backupBranch, `refs/remotes/origin/${backupBranch}`]);
      await git.raw(['rm', '-r', '--ignore-unmatch', '.']);
    } else await git.checkout(['--orphan', backupBranch]);
    copyPaths(store, target);
    const { last } = publicationStatus(store);
    const baseline = new ContentStore(target.path('public-baseline'));
    if (last) copyPaths(last.store, baseline);
    const media = [...externalMedia(target), ...externalMedia(baseline)];
    const external = [...new Set(media.map(item => item.url))];
    const objectKeys = [...new Set([...backupMediaKeys(store), ...media.flatMap(item => item.objectKey ? [item.objectKey] : [])])].sort();
    writeJson(target.path('cairn-backup.json'), { version: 1, receipt: last?.receipt, external, objectKeys });
    await git.raw(['add', '-f', '--all']);
    if ((await git.diff(['--cached', '--name-only'])).trim()) await git.commit('Back up Cairn site');
    await git.push('origin', backupBranch);
    recordBackupMedia(store, objectKeys);
    const result = { remote, at: new Date().toISOString() };
    writeJson(store.path(backupStatusFile), result);
    return result;
  } catch (error) {
    const failure = error instanceof StudioError ? error : new StudioError(502, '备份失败。请检查 Git、GitHub CLI 登录、私人仓库权限和网络，再重试。');
    writeJson(store.path(backupStatusFile), { remote, at: backupStatus(store)?.at, error: failure.message });
    throw failure;
  } finally { rmSync(location, { recursive: true, force: true }); }
}

export function restoreBackup(store: ContentStore, directory: string) {
  const source = new ContentStore(directory);
  if (existsSync(store.path('site.json'))) throw new StudioError(409, '请选择空目录恢复备份');
  const metadata = readJson(source.path('cairn-backup.json')) as { version?: number; receipt?: unknown; objectKeys?: string[] };
  if (metadata.version !== 1) throw new StudioError(400, '无法识别此备份');
  const receipt = metadata.receipt ? receiptSchema.parse(metadata.receipt) : undefined;
  source.site();
  copyPaths(source, store);
  restoreWritingSources(store);
  const baseline = new ContentStore(source.path('public-baseline'));
  if (receipt) {
    baseline.site();
    copyPaths(baseline, new ContentStore(store.path(`${snapshotPath(receipt.accountId, receipt.worker)}/input`)));
    const { snapshotDir: _snapshotDir, ...restoredReceipt } = receipt;
    recordReceipt(store, restoredReceipt, true);
  }
  const media = [...externalMedia(source), ...(receipt ? externalMedia(baseline) : [])];
  const objectKeys = [...metadata.objectKeys ?? [], ...media.flatMap(item => item.objectKey ? [item.objectKey] : [])];
  if (objectKeys.length) recordBackupMedia(store, objectKeys);
  return { directory: store.root, url: receipt ? receipt.url : store.site().url };
}
