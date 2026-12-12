import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { contentAssetPath, extractMarkdownMediaIds }  from '@cairn/shared';
import type { Media } from '@cairn/shared';
import exifr from 'exifr';
import sharp from 'sharp';
import type { LocalSettings, RemoteMedia } from '../contracts.ts';
import { hash, identifier, readJson, StudioError, writeJson } from './fs-utils.ts';
import { privateDirectory } from './local-settings.ts';
import { publishedMediaUsage } from './publication-state.ts';
import { themeHistory } from './theme-history.ts';
import { readProposal } from './edits.ts';
import type { ContentStore } from './store.ts';

export const runFile = promisify(execFile);
const opticalFields = ['FocalLength', 'FNumber', 'ExposureTime', 'ISO'];

export async function hasFfmpeg(run = runFile) {
  try { await run('ffmpeg', ['-version']); return true; }
  catch { return false; }
}

export function r2Client(config: NonNullable<LocalSettings['r2']>) {
  return new S3Client({ region: 'auto', endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey } });
}

export const cachedMediaPath = (store: ContentStore, id: string, objectKey: string) => store.path(`.cairn/media-cache/${identifier.parse(id)}/${hash(objectKey)}/${basename(objectKey)}`);

export function mediaFile(store: ContentStore, file: string) {
  return contentAssetPath(store.root, file, true);
}

export class MediaLibrary {
  readonly store: ContentStore;
  readonly ffmpeg: boolean;
  private readonly run: typeof runFile;
  private readonly makeR2: typeof r2Client;

  constructor(store: ContentStore, ffmpeg: boolean, run = runFile, makeR2 = r2Client) {
    this.store = store;
    this.ffmpeg = ffmpeg;
    this.run = run;
    this.makeR2 = makeR2;
  }

  private save(bytes: Buffer, extension: string, fields: { width: number; height: number; exif?: string } & (
    { kind: 'image' | 'gif' } | { kind: 'video'; duration: number; posterMediaId: string }
  ), r2?: LocalSettings['r2']) {
    const digest = hash(bytes);
    const existing = this.store.list('media').find(entry => entry.data.hash === digest);
    if (existing) return existing;
    const id = `media-${digest.slice(0, 24)}`;
    const file = `${id}.${extension}`;
    const directory = r2 ? join(privateDirectory(this.store.root), 'media-staging') : this.store.path('assets');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, file), bytes);
    return this.store.save('media', id, { data: { id, file, status: 'draft', hash: digest, ...fields } });
  }

  async image(bytes: Buffer, r2?: LocalSettings['r2']) {
    const metadata = await sharp(bytes).metadata().catch(() => { throw new StudioError(400, '无法读取图片'); });
    const animated = (metadata.pages ?? 1) > 1;
    const optical = await exifr.parse(bytes, { pick: opticalFields, gps: false }).catch(() => undefined);
    const exif = optical && [
      optical.FocalLength && `${optical.FocalLength} mm`,
      optical.FNumber && `f/${optical.FNumber}`,
      optical.ExposureTime && (optical.ExposureTime < 1 ? `1/${Math.round(1 / optical.ExposureTime)} s` : `${optical.ExposureTime} s`),
      optical.ISO && `ISO ${optical.ISO}`,
    ].filter(Boolean).join('  ');
    const { data, info } = await sharp(bytes, { animated }).rotate()
      .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 }).toBuffer({ resolveWithObject: true })
      .catch(() => { throw new StudioError(400, '无法读取图片'); });
    const { pageHeight, height, width } = await sharp(data, { animated }).metadata();
    return this.save(data, 'webp', { kind: animated ? 'gif' : 'image', width: width ?? info.width,
      height: pageHeight ?? height ?? info.height, exif: exif || undefined }, r2);
  }

  async import(bytes: Buffer, name: string, r2?: LocalSettings['r2']) {
    const ext = extname(name).toLowerCase();
    if (!['.mp4', '.mov', '.webm'].includes(ext)) return this.image(bytes, r2);
    if (!this.ffmpeg) throw new StudioError(400, '视频需要 FFmpeg。可运行 winget install Gyan.FFmpeg，安装后重启工作台。');
    const directory = await mkdtemp(join(tmpdir(), 'cairn-media-'));
    try {
      const input = join(directory, `source${ext}`);
      const video = join(directory, 'video.mp4');
      const frame = join(directory, 'frame.webp');
      const run = (program: string, args: string[]) => this.run(program, args).catch(() => {
        throw new StudioError(400, '无法处理这个视频，请确认文件能播放，并使用新版 FFmpeg');
      });
      await writeFile(input, bytes);
      await run('ffmpeg', ['-nostdin', '-i', input, '-map', '0:v:0', '-map', '0:a:0?',
        '-vf', "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-map_metadata', '-1', '-movflags', '+faststart', video]);
      const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
        'stream=width,height:format=duration', '-of', 'json', video]);
      const { streams: [size], format } = JSON.parse(stdout);
      await run('ffmpeg', ['-nostdin', '-i', video, '-frames:v', '1', frame]);
      const poster = await this.image(await readFile(frame), r2);
      return this.save(await readFile(video), 'mp4', { kind: 'video', width: size.width, height: size.height,
        duration: Number(format.duration), posterMediaId: poster.data.id }, r2);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  references() {
    const references = this.store.references();
    const collect = (text: string) => new Set([...extractMarkdownMediaIds(text), ...Array.from(text.matchAll(/media:([a-z0-9-]+)/g), item => item[1])]);
    for (const { css } of themeHistory(this.store)) references.set('主题历史', collect(css));
    const directory = this.store.path('.cairn/proposals');
    if (existsSync(directory)) for (const file of readdirSync(directory)) {
      if (!file.endsWith('.json') || Date.now() - statSync(join(directory, file)).mtimeMs > 24 * 60 * 60_000) continue;
      references.set(file, collect(readProposal(this.store, file.slice(0, -5)).changes.map(change => change.value).join('\n')));
    }
    return references;
  }

  private removeLocal(key: string, media: Media) {
    if ('file' in media && !this.store.list('media').some(item => item.key !== key && 'file' in item.data && item.data.file === media.file)) {
      rmSync(mediaFile(this.store, media.file), { force: true });
    }
    this.store.remove('media', key);
  }

  private remotePath(objectKey: string) { return this.store.path(`.cairn/remote-media/${hash(objectKey)}.json`); }

  remoteItems(): RemoteMedia[] {
    const path = this.store.path('.cairn/remote-media');
    const removed = existsSync(path) ? readdirSync(path).map(file => readJson(join(path, file)) as RemoteMedia) : [];
    const present = this.store.list('media').flatMap(({ data }) => data.objectKey && 'url' in data ? [{ id: data.id, url: data.url, objectKey: data.objectKey }] : []);
    const items = new Map([...removed, ...present].map(item => [item.objectKey, item]));
    const references = this.references();
    return [...items.values()].map(item => ({ ...item, protectedBy: publishedMediaUsage(this.store, item.objectKey) ||
      this.store.mediaReferenceLocations(item.id, references).map(item => item.label).join('、') || undefined }));
  }

  async removeRemote(objectKey: string, r2: LocalSettings['r2']) {
    const item = this.remoteItems().find(item => item.objectKey === objectKey);
    if (!item) throw new StudioError(404, '找不到 R2 对象');
    if (item.protectedBy) throw new StudioError(409, `${item.protectedBy}仍在使用这项媒体`);
    if (!r2) throw new StudioError(400, '请先在设置中启用 R2');
    if (!item.url.startsWith(`${r2.publicBaseUrl.replace(/\/$/, '')}/`)) throw new StudioError(400, '此对象属于其他 R2 公开地址');
    const client = this.makeR2(r2);
    try { await client.send(new DeleteObjectCommand({ Bucket: r2.bucket, Key: objectKey })); }
    finally { client.destroy(); }
    const entry = this.store.list('media').find(({ data }) => data.objectKey === objectKey);
    if (entry) this.removeLocal(entry.key, entry.data);
    rmSync(this.remotePath(objectKey), { force: true });
    return { removed: true };
  }

  removeBatch(keys: string[]) {
    const removed: string[] = [];
    const kept: { id: string; references: string[] }[] = [];
    const selected = [...new Set(keys)].map(key => this.store.get('media', key)).filter(item => item !== undefined);
    const remove = ({ key, data }: typeof selected[number], poster = false) => {
      const references = this.store.mediaReferenceLocations(data.id, this.references()).map(item => item.label);
      if (references.length) { if (!poster) kept.push({ id: data.id, references }); return; }
      if (data.objectKey && 'url' in data) {
        privateDirectory(this.store.root);
        writeJson(this.remotePath(data.objectKey), { id: data.id, objectKey: data.objectKey, url: data.url });
      }
      this.removeLocal(key, data);
      removed.push(key);
    };
    for (const item of selected.filter(item => item.data.kind === 'video')) {
      remove(item);
      if (item.data.kind !== 'video' || !removed.includes(item.key)) continue;
      const poster = this.store.get('media', item.data.posterMediaId);
      if (poster) remove(poster, true);
    }
    for (const item of selected.filter(item => item.data.kind !== 'video' && !removed.includes(item.key))) remove(item);
    return { removed, kept };
  }

  async remove(key: string, r2?: LocalSettings['r2'], referencesRemovedOnline = false) {
    const entry = this.store.get('media', key);
    if (!entry) throw new StudioError(404, '媒体不存在');
    const references = this.store.mediaReferences(entry.data.id);
    if (references.length) throw new StudioError(400, `媒体仍被引用\n${references.join('\n')}`);
    const media = entry.data;
    if (media.objectKey) {
      const usage = publishedMediaUsage(this.store, media.objectKey);
      if (usage === '已上线版本') throw new StudioError(409, '已上线版本仍在使用这项媒体。请先发布移除引用的版本。');
      if (usage === '私人备份') throw new StudioError(409, '私人备份仍在使用这项媒体。');
      if (usage) throw new StudioError(409, '待发布的访客版仍在使用这项媒体。请先撤下或重新生成访客版。');
      if (!r2) throw new StudioError(400, '请先在设置中启用 R2');
      if (!referencesRemovedOnline) throw new StudioError(400, '请确认线上已移除引用，再删除 R2 媒体');
      const client = this.makeR2(r2);
      try { await client.send(new DeleteObjectCommand({ Bucket: r2.bucket, Key: media.objectKey })); }
      finally { client.destroy(); }
    }
    this.removeLocal(key, media);
  }
}

export function mediaKey(media: Media) {
  return 'file' in media ? `media/${basename(media.file)}` : media.objectKey ?? `media/${media.id}`;
}
