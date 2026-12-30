import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isVoiceAttachment } from '@tencent-connect/qqbot-nodejs/protocol';
import type { MessageAttachment } from '../types.js';
import { downloadRemoteMedia } from '../adapter/media.js';
import { getHomeDir, getQQBotMediaDir } from '../utils/platform.js';

type Log = { error: (message: string) => void };

interface ArchiveSlot {
  contentType: string;
  filename?: string;
  asrText?: string;
  file?: string;
  wav?: boolean;
}

export interface PreparedAttachment {
  source: MessageAttachment;
  localPath?: string;
  wav?: boolean;
}

const MAX_BACKGROUND_DOWNLOADS = 2;
const pendingDownloads = new Map<string, Promise<string | undefined>>();
const runningArchives = new Map<string, Promise<PreparedAttachment[]>>();
const archiveQueue = new Map<string, { attachments: MessageAttachment[]; log?: Log }>();
let activeBackground = 0;
let scheduled = false;

export function mediaArchiveKey(
  accountId: string | undefined,
  target: { scope: string; targetId?: string } | undefined,
  ref: string | undefined,
): string | undefined {
  if (!accountId || !target?.scope || !target.targetId || !ref) return undefined;
  return createHash('sha256').update(JSON.stringify([accountId, target.scope, target.targetId, ref])).digest('hex');
}

export function enqueueMediaArchive(key: string, attachments: MessageAttachment[], log?: Log): void {
  if (runningArchives.has(key) || archiveQueue.has(key)) return;
  archiveQueue.set(key, { attachments, log });
  scheduleArchiveQueue();
}

function scheduleArchiveQueue(): void {
  if (scheduled || activeBackground >= MAX_BACKGROUND_DOWNLOADS || !archiveQueue.size) return;
  scheduled = true;
  setImmediate(() => {
    scheduled = false;
    for (const [key, { attachments, log }] of archiveQueue) {
      if (activeBackground >= MAX_BACKGROUND_DOWNLOADS) break;
      activeBackground++;
      void prepareArchive(key, attachments, false, log).finally(() => {
        activeBackground--;
        scheduleArchiveQueue();
      });
    }
  });
}

/** 引用优先复用原消息的归档。当前消息或引用消息需要附件时，可以提取尚在排队的归档任务。 */
export async function prepareMessageMedia(
  key: string | undefined,
  attachments: MessageAttachment[],
  isQuote: boolean,
  log?: Log,
): Promise<PreparedAttachment[]> {
  if (!key) return Promise.all(attachments.map((source) => downloadAttachment(source, log)));

  const queued = archiveQueue.get(key);
  const running = runningArchives.get(key);
  const prepared = await (running ?? (queued
    ? prepareArchive(key, queued.attachments, false, queued.log)
    : prepareArchive(key, attachments, isQuote, log)));

  // 引用先等原消息的下载；只有原消息没存全时才使用引用附带的新链接补齐。
  const media = isQuote && (queued || running) && (!prepared.length || prepared.some((item) => !item.localPath)) && attachments.length
    ? await prepareArchive(key, attachments, true, log)
    : prepared;
  return Promise.all(media.map((item, index) => exposeMedia(key, item, index, log)));
}

function prepareArchive(
  key: string,
  attachments: MessageAttachment[],
  isQuote: boolean,
  log?: Log,
): Promise<PreparedAttachment[]> {
  archiveQueue.delete(key);
  const pending = runningArchives.get(key);
  if (pending) return pending;
  const running = saveMessageMedia(key, attachments, isQuote, log)
    .catch((err: unknown): PreparedAttachment[] => {
      log?.error(`Attachment archive failed: ${describeError(err)}`);
      return attachments.map((source) => ({ source }));
    })
    .finally(() => runningArchives.delete(key));
  runningArchives.set(key, running);
  return running;
}

function archiveDir(key: string): string {
  // 宿主会清理临时 media 目录。原文件放在插件数据目录，供之后的引用复用。
  return path.join(getHomeDir(), '.openclaw', 'qqbot', 'media-archive', key.slice(0, 2), key);
}

async function readManifest(file: string): Promise<ArchiveSlot[] | undefined> {
  try {
    const data: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (Array.isArray(data) && data.every((row) => row && typeof row.contentType === 'string')) return data;
  } catch (err) {
    if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return undefined;
}

async function isRegularFile(file: string): Promise<boolean> {
  return lstat(file).then((stat) => stat.isFile(), () => false);
}

async function saveMessageMedia(
  key: string,
  candidates: MessageAttachment[],
  isQuote: boolean,
  log?: Log,
): Promise<PreparedAttachment[]> {
  const dir = archiveDir(key);
  const manifest = path.join(dir, 'attachments.json');
  const existing = await readManifest(manifest);
  const slots = existing ?? candidates.map(toArchiveSlot);
  const result: PreparedAttachment[] = [];
  let changed = !existing && slots.length > 0;

  for (const [index, slot] of slots.entries()) {
    const source = isQuote && existing
      ? quoteSource(slot, quoteCandidate(candidates, slots, index))
      : candidates[index] ?? fromArchiveSlot(slot);
    const file = slot.file && /^[\da-f-]{36}\.[a-z\d]{1,16}$/i.test(slot.file) ? path.join(dir, slot.file) : undefined;
    if (file && await isRegularFile(file)) {
      result.push({ source, localPath: file, wav: slot.wav });
      continue;
    }

    const downloaded = await downloadAttachment(source, log);
    if (downloaded.localPath) {
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const ext = path.extname(downloaded.localPath);
        const name = randomUUID() + (/^\.[a-z\d]{1,16}$/i.test(ext) ? ext : '.bin');
        const permanentPath = path.join(dir, name);
        await linkOrCopy(downloaded.localPath, permanentPath);
        slot.file = name;
        slot.wav = downloaded.wav;
        changed = true;
        result.push({ source, localPath: permanentPath, wav: slot.wav });
      } catch (err) {
        log?.error(`Attachment could not be saved to the archive: ${describeError(err)}`);
        result.push(downloaded);
      }
    } else {
      result.push({ source });
    }
  }

  if (changed) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const staged = path.join(dir, `.${randomUUID()}.tmp`);
    try {
      await writeFile(staged, JSON.stringify(slots), { flag: 'wx', mode: 0o600 });
      await rename(staged, manifest);
    } finally {
      await unlink(staged).catch(() => {});
    }
  }
  return result;
}

function toArchiveSlot(source: MessageAttachment): ArchiveSlot {
  const contentType = isVoiceAttachment(source) && !source.content_type?.startsWith('audio/')
    ? 'audio/silk' : source.content_type || 'application/octet-stream';
  return { contentType, filename: source.filename, asrText: source.asr_refer_text };
}

function fromArchiveSlot(slot: ArchiveSlot): MessageAttachment {
  return { content_type: slot.contentType, filename: slot.filename, asr_refer_text: slot.asrText, url: '' };
}

function quoteSource(slot: ArchiveSlot, candidate: MessageAttachment | undefined): MessageAttachment {
  return {
    ...fromArchiveSlot(slot),
    url: candidate?.url ?? '',
    voice_wav_url: candidate?.voice_wav_url,
    asr_refer_text: candidate?.asr_refer_text ?? slot.asrText,
  };
}

function quoteCandidate(attachments: MessageAttachment[], slots: ArchiveSlot[], index: number) {
  const slot = slots[index];
  const sameKind = (candidate: MessageAttachment) =>
    candidate.content_type?.split('/')[0] === slot.contentType.split('/')[0];
  const named = slot.filename ? attachments.filter((candidate) => candidate.filename === slot.filename && sameKind(candidate)) : [];
  if (named.length === 1) return named[0];
  const positional = attachments.length === slots.length ? attachments[index] : undefined;
  return positional && sameKind(positional) ? positional : undefined;
}

async function exposeMedia(key: string, item: PreparedAttachment, index: number, log?: Log): Promise<PreparedAttachment> {
  if (!item.localPath) return item;
  try {
    // 在宿主允许读取的媒体目录呈现归档文件。硬链接不可用时异步复制本地文件。
    const dir = getQQBotMediaDir('downloads', 'archive', key);
    const file = path.join(dir, `${index}-${path.basename(item.localPath)}`);
    await linkOrCopy(item.localPath, file);
    return { ...item, localPath: file };
  } catch (err) {
    log?.error(`Attachment could not be made available to OpenClaw: ${describeError(err)}`);
    return { source: item.source };
  }
}

async function linkOrCopy(source: string, target: string): Promise<void> {
  try {
    await link(source, target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' && await isRegularFile(target)) return;
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP') throw err;
    const staged = `${target}.${randomUUID()}.tmp`;
    try {
      await copyFile(source, staged, constants.COPYFILE_EXCL);
      await rename(staged, target);
    } finally {
      await unlink(staged).catch(() => {});
    }
  }
}

export function normalizeMediaUrl(url?: string): string {
  if (!url) return '';
  return url.startsWith('//') ? `https:${url}` : url;
}

async function downloadAttachment(source: MessageAttachment, log?: Log): Promise<PreparedAttachment> {
  const wavUrl = isVoiceAttachment(source) ? normalizeMediaUrl(source.voice_wav_url) : '';
  const wav = await downloadOnce(wavUrl, 'voice.wav', log);
  if (wav) return { source, localPath: wav, wav: true };
  return { source, localPath: await downloadOnce(normalizeMediaUrl(source.url), source.filename, log) };
}

function downloadOnce(url: string, filename?: string, log?: Log): Promise<string | undefined> {
  if (!url.startsWith('https://')) return Promise.resolve(undefined);
  const pending = pendingDownloads.get(url);
  if (pending) return pending;
  const download = Promise.resolve().then(() => downloadRemoteMedia({
    url,
    subdir: 'qqbot/downloads',
    originalFilename: filename,
    maxBytes: 500 * 1024 * 1024,
    timeoutMs: 120_000,
  }))
    .then((result) => result.path)
    .catch((err: unknown) => {
      log?.error(`Attachment download failed: ${describeError(err)}`);
      return undefined;
    })
    .finally(() => pendingDownloads.delete(url));
  pendingDownloads.set(url, download);
  return download;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
