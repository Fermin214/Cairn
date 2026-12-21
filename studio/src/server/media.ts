import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { contentAssetPath } from '@cairn/shared/node';
import type { Media } from '@cairn/shared';
import exifr from 'exifr';
import sharp from 'sharp';
import type { LocalSettings, RemoteMedia } from '../contracts.ts';
import { hash, readJson, StudioError, withEditLock, withPublishLock, writeJson } from './fs-utils.ts';
import { runFile } from './ffmpeg.ts';
import type { FfmpegState } from './ffmpeg.ts';
import { r2Configured, readSettings } from './local-settings.ts';
import { publishedMediaUsage } from './receipt.ts';
import type { ContentStore } from './store.ts';

const opticalFields = ['FocalLength', 'FNumber', 'ExposureTime', 'ISO'];
const videoBrands = ['isom', 'mp41', 'mp42', 'M4V ', 'qt  '];

export function videoExtension(name: string, header?: Buffer) {
  const ext = extname(name).toLowerCase();
  if (['.mp4', '.mov', '.webm'].includes(ext)) return ext;
  if (ext || !header || header.length < 4) return;
  if (header.readUInt32BE(0) === 0x1a45dfa3) return '.webm';
  if (header.length < 12 || header.toString('latin1', 4, 8) !== 'ftyp') return;
  const brand = header.toString('latin1', 8, 12);
  if (videoBrands.includes(brand)) return brand === 'qt  ' ? '.mov' : '.mp4';
}

export function r2Client(config: Pick<NonNullable<LocalSettings['r2']>, 'accountId' | 'accessKeyId' | 'secretAccessKey'>) {
  return new S3Client({ region: 'auto', endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey } });
}

export function mediaFile(store: ContentStore, file: string) {
  return contentAssetPath(store.root, file);
}

const generatingThumbnails = new Map<string, Promise<string>>();

export async function thumbnail(store: ContentStore, file: string, id: string) {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return file;
  const folder = store.path('.cairn/thumbs');
  const target = join(folder, `${hash(id).slice(0, 20)}-${stat.mtimeMs}-${stat.size}.webp`);
  const pending = generatingThumbnails.get(target);
  if (pending) return pending;
  if (existsSync(target)) return target;
  const generate = async () => {
    mkdirSync(folder, { recursive: true });
    await writeFile(target, await sharp(file).rotate().resize({ width: 400, withoutEnlargement: true }).webp().toBuffer());
    return target;
  };
  const request = generate().catch(() => file).finally(() => generatingThumbnails.delete(target));
  generatingThumbnails.set(target, request);
  return request;
}

export class MediaLibrary {
  readonly store: ContentStore;
  ffmpeg: boolean;
  ffmpegReady?: Promise<boolean>;
  ffmpegState: FfmpegState;
  private readonly run: typeof runFile;
  private readonly makeR2: typeof r2Client;

  constructor(store: ContentStore, ffmpeg: boolean, run = runFile, makeR2 = r2Client) {
    this.ffmpegState = ffmpeg ? 'available' : 'unavailable';
    this.store = store;
    this.ffmpeg = ffmpeg;
    this.run = run;
    this.makeR2 = makeR2;
  }

  private save(bytes: Buffer, extension: string, fields: { width: number; height: number; exif?: string } & (
    { kind: 'image' | 'gif' } | { kind: 'video'; duration: number; posterMediaId: string }
  ), onReuse?: () => void) {
    if (bytes.length > 25 * 1024 * 1024 && !r2Configured(readSettings(this.store.root).r2)) {
      throw new StudioError(400, '处理后的媒体超过 25 MiB。请压缩文件，或在设置中启用 R2 后再导入。');
    }
    const digest = hash(bytes);
    const existing = this.store.list('media').find(entry => entry.data.hash === digest);
    if (existing) { onReuse?.(); return existing; }
    const id = `media-${digest.slice(0, 24)}`;
    const file = `${id}.${extension}`;
    this.store.writeAsset(file, bytes);
    return this.store.save('media', id, { data: { id, file, hash: digest, ...fields } });
  }

  async prepareImage(bytes: Buffer) {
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
    return (onReuse?: () => void) => this.save(data, 'webp', { kind: animated ? 'gif' : 'image', width: width ?? info.width,
      height: pageHeight ?? height ?? info.height, exif: exif || undefined }, onReuse);
  }

  async prepareImport(bytes: Buffer, name: string) {
    if (/\.hei[cf]$/i.test(name)) throw new StudioError(400, '请先将 HEIC/HEIF 转换为 JPEG、PNG 或 AVIF，再重新导入。');
    const ext = videoExtension(name, bytes);
    if (!ext) return this.prepareImage(bytes);
    if (!this.ffmpeg && this.ffmpegReady) this.ffmpeg = await this.ffmpegReady;
    if (!this.ffmpeg) throw new StudioError(400, `视频需要 FFmpeg。${process.platform === 'win32' ? '运行 winget install Gyan.FFmpeg' : process.platform === 'darwin' ? '运行 brew install ffmpeg' : '用系统包管理器安装 ffmpeg'}，安装后重启工作台。`);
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
      const savePoster = await this.prepareImage(await readFile(frame));
      const videoBytes = await readFile(video);
      return (onReuse?: () => void) => this.save(videoBytes, 'mp4', { kind: 'video', width: size.width, height: size.height,
        duration: Number(format.duration), posterMediaId: savePoster().data.id }, onReuse);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  references() { return this.store.references(); }

  private removeLocal(key: string, media: Media) {
    if (!this.store.list('media').some(item => item.key !== key && item.data.file === media.file)) {
      this.store.removeFile(`assets/${media.file}`);
    }
    this.store.remove('media', key);
  }

  private remotePath(objectKey: string) { return this.store.path(`.cairn/remote-media/${hash(objectKey)}.json`); }

  rememberRemote({ id, objectKey, url }: Media) {
    if (objectKey && url) writeJson(this.remotePath(objectKey), { id, objectKey, url });
  }

  remoteItems(): RemoteMedia[] {
    const path = this.store.path('.cairn/remote-media');
    const removed = existsSync(path) ? readdirSync(path).filter(file => !file.startsWith('.') && file.endsWith('.json'))
      .map(file => readJson(join(path, file)) as RemoteMedia) : [];
    const present = this.store.list('media').flatMap(({ data }) => data.objectKey && data.url ? [{ id: data.id, url: data.url, objectKey: data.objectKey }] : []);
    const currentKeys = new Set(present.map(item => item.objectKey));
    const items = new Map([...removed, ...present].map(item => [item.objectKey, item]));
    const references = this.references();
    return [...items.values()].map(item => ({ ...item, protectedBy: publishedMediaUsage(this.store, item.objectKey) ||
      (currentKeys.has(item.objectKey) ? this.store.mediaReferenceLocations(item.id, references).map(item => item.label).join('、') : undefined) || undefined }));
  }

  removeRemote(objectKey: string, r2: LocalSettings['r2']) {
    return withPublishLock(this.store.root, () => this.deleteRemote(objectKey, r2));
  }

  private async deleteRemote(objectKey: string, r2: LocalSettings['r2']) {
    const item = this.remoteItems().find(item => item.objectKey === objectKey);
    if (!item) throw new StudioError(404, '找不到 R2 对象');
    if (item.protectedBy) throw new StudioError(409, `${item.protectedBy}仍在使用这项媒体`);
    if (!r2Configured(r2)) throw new StudioError(400, '请先在设置中启用 R2');
    if (!item.url.startsWith(`${r2.publicBaseUrl.replace(/\/$/, '')}/`)) throw new StudioError(400, '此对象属于其他 R2 公开地址');
    const client = this.makeR2(r2);
    try { await client.send(new DeleteObjectCommand({ Bucket: r2.bucket, Key: objectKey })); }
    finally { client.destroy(); }
    await withEditLock(this.store.root, () => {
      const entry = this.store.list('media').find(({ data }) => data.objectKey === objectKey);
      if (entry) {
        if (existsSync(mediaFile(this.store, entry.data.file))) {
          this.store.save('media', entry.key, { data: { ...entry.data, url: undefined, objectKey: undefined } });
        } else this.store.remove('media', entry.key);
      }
      rmSync(this.remotePath(objectKey), { force: true });
    });
    return { removed: true };
  }

  removeBatch(keys: string[]) {
    const removed: string[] = [];
    const kept: { id: string; references: string[] }[] = [];
    const selected = [...new Set(keys)].map(key => this.store.get('media', key)).filter(item => item !== undefined);
    const remove = ({ key, data }: typeof selected[number], poster = false) => {
      const references = this.store.mediaReferenceLocations(data.id, this.references()).map(item => item.label);
      if (references.length) { if (!poster) kept.push({ id: data.id, references }); return; }
      this.rememberRemote(data);
      this.removeLocal(key, data);
      removed.push(key);
    };
    for (const item of selected.filter(item => item.data.kind === 'video')) {
      remove(item);
      if (!item.data.posterMediaId || !removed.includes(item.key)) continue;
      const poster = this.store.get('media', item.data.posterMediaId);
      if (poster) remove(poster, true);
    }
    for (const item of selected.filter(item => item.data.kind !== 'video' && !removed.includes(item.key))) remove(item);
    return { removed, kept };
  }
}

export function mediaKey(media: Media, digest: string) {
  return `media/${digest}${extname(media.file)}`;
}
