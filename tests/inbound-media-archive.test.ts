import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MiddlewareContext, ResolvedQuote } from '@tencent-connect/qqbot-nodejs';
import { afterEach, beforeEach, it, vi } from 'vitest';
import type { MessageAttachment } from '../src/types.js';

const { download, storage } = vi.hoisted(() => ({
  download: vi.fn<(opts: { url: string }) => Promise<{ path: string }>>(),
  storage: { root: '' },
}));
vi.mock('../src/adapter/media.js', () => ({ downloadRemoteMedia: download }));
vi.mock('../src/adapter/resolve.js', () => ({ getAdapters: () => ({ getConfig: () => ({}) }) }));
vi.mock('../src/utils/platform.js', async (load) => ({
  ...await load<typeof import('../src/utils/platform.js')>(),
  getHomeDir: () => storage.root,
  getQQBotMediaDir: (...parts: string[]) => {
    const dir = path.join(storage.root, '.openclaw', 'media', 'qqbot', ...parts);
    mkdirSync(dir, { recursive: true });
    return dir;
  },
}));

import { archiveIncomingAttachments, attachmentProcessor, type ProcessedAttachments } from '../src/middleware/attachment.js';
import { mediaArchiveKey } from '../src/features/inbound-media-archive.js';

const accountId = 'test-account';
const group = 'group-a';
const originalRef = 'original-ref';
const expired = 'https://media.example.invalid/image.png?signature=old';
const refreshed = 'https://media.example.invalid/image.png?signature=new';
const next = async () => {};
const processor = () => attachmentProcessor({ accountId, getRuntime: () => ({}) });

function context(input: { ref?: string; groupId?: string; attachments?: MessageAttachment[]; quote?: ResolvedQuote } = {}) {
  return {
    replyTarget: { scope: 'group', targetId: input.groupId ?? group },
    message: { kind: 'group', msgIdx: input.ref ?? 'text-ref', attachments: input.attachments ?? [] },
    state: input.quote ? { quote: input.quote } : {},
    log: { info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as MiddlewareContext;
}

function quote(refKey: string, url?: string): ResolvedQuote {
  return { refKey, source: url ? 'msg_elements' : 'none', text: '',
    attachments: url ? [{ url, contentType: 'image/png', filename: 'image.png' }] : undefined };
}

function image(url: string): MessageAttachment {
  return { content_type: 'image/png', filename: 'image.png', url };
}

function quotedFile(ctx: MiddlewareContext): string {
  const result = ctx.state.quotedAttachments as ProcessedAttachments;
  assert.equal(result.localMediaPaths.length, 1);
  return result.localMediaPaths[0];
}

function manifestPath(ref: string) {
  const key = mediaArchiveKey(accountId, { scope: 'group', targetId: group }, ref)!;
  return path.join(storage.root, '.openclaw', 'qqbot', 'media-archive', key.slice(0, 2), key, 'attachments.json');
}

async function stageFile(name: string, data: string) {
  const file = path.join(storage.root, name);
  await writeFile(file, data);
  return file;
}

beforeEach(async () => {
  storage.root = await mkdtemp(path.join(os.tmpdir(), 'qqbot-archive-test-'));
  download.mockReset();
});

afterEach(async () => {
  await rm(storage.root, { recursive: true, force: true });
});

it('无须回复的原消息也会入档，之后重载插件或链接变化都直接读本地', async () => {
  const stagingFile = await stageFile('download.png', 'archived-image');
  download.mockResolvedValueOnce({ path: stagingFile });
  await archiveIncomingAttachments(accountId)(context({ ref: originalRef, attachments: [image(expired)] }), next);
  await vi.waitFor(async () => assert.match(await readFile(manifestPath(originalRef), 'utf8'), /"file"/));
  await unlink(stagingFile);

  vi.resetModules();
  const { attachmentProcessor: afterRestart } = await import('../src/middleware/attachment.js');
  const process = afterRestart({ accountId, getRuntime: () => ({}) });

  const withoutUrl = context({ quote: quote(originalRef) });
  await process(withoutUrl, next);
  assert.equal(await readFile(quotedFile(withoutUrl), 'utf8'), 'archived-image');
  // 宿主清理临时媒体后，下次引用从持久文件重新呈现给模型。
  await unlink(quotedFile(withoutUrl));

  const withNewUrl = context({ quote: quote(originalRef, refreshed) });
  await process(withNewUrl, next);
  assert.equal(await readFile(quotedFile(withNewUrl), 'utf8'), 'archived-image');
  assert.deepEqual(download.mock.calls.map(([opts]) => opts.url), [expired]);
});

it('原图仍在下载时纯文字可以先处理，引用只等待同一份下载', async () => {
  const stagingFile = await stageFile('delayed.png', 'one-download');
  let finish!: (value: { path: string }) => void;
  download.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await archiveIncomingAttachments(accountId)(context({ ref: originalRef, attachments: [image(expired)] }), next);
  await vi.waitFor(() => assert.equal(download.mock.calls.length, 1));

  const delayedQuote = context({ quote: quote(originalRef, refreshed) });
  const quoteNext = vi.fn(next);
  const quoting = processor()(delayedQuote, quoteNext);
  try {
    const textNext = vi.fn(next);
    await processor()(context(), textNext);
    assert.equal(textNext.mock.calls.length, 1);
    assert.equal(quoteNext.mock.calls.length, 0);
    assert.equal(download.mock.calls.length, 1);
  } finally {
    finish({ path: stagingFile });
    await quoting;
  }
  assert.equal(await readFile(quotedFile(delayedQuote), 'utf8'), 'one-download');
  assert.equal(download.mock.calls.length, 1);
});

it('同一个引用索引不会读到其他群或其他账号归档的文件', async () => {
  const stagingFile = await stageFile('private.png', 'group-a only');
  download.mockResolvedValueOnce({ path: stagingFile });
  await archiveIncomingAttachments(accountId)(context({ ref: originalRef, attachments: [image(expired)] }), next);
  await vi.waitFor(async () => assert.match(await readFile(manifestPath(originalRef), 'utf8'), /"file"/));

  const otherGroup = context({ groupId: 'group-b', quote: quote(originalRef) });
  await processor()(otherGroup, next);
  assert.equal(otherGroup.state.quotedAttachments, undefined);

  const otherAccount = context({ quote: quote(originalRef) });
  await attachmentProcessor({ accountId: 'other-account', getRuntime: () => ({}) })(otherAccount, next);
  assert.equal(otherAccount.state.quotedAttachments, undefined);
  assert.equal(download.mock.calls.length, 1);
});

it('原消息的图片、语音和文件都能在不带链接的引用中读取', async () => {
  const picture = await stageFile('palette.png', 'picture');
  const voice = await stageFile('recording.wav', 'voice');
  const document = await stageFile('notes.pdf', 'document');
  download.mockResolvedValueOnce({ path: picture }).mockResolvedValueOnce({ path: voice })
    .mockResolvedValueOnce({ path: document });
  const media = [image(expired),
    { content_type: 'voice', url: 'https://media.example.invalid/recording.silk',
      voice_wav_url: 'https://media.example.invalid/recording.wav', asr_refer_text: '你好' },
    { content_type: 'application/pdf', url: 'https://media.example.invalid/notes.pdf', filename: 'notes.pdf' },
  ];
  await archiveIncomingAttachments(accountId)(context({ ref: originalRef, attachments: media }), next);
  await vi.waitFor(async () => {
    const rows = JSON.parse(await readFile(manifestPath(originalRef), 'utf8')) as Array<{ file?: string }>;
    assert.equal(rows.filter((row) => row.file).length, 3);
  });

  const quoted = context({ quote: quote(originalRef) });
  await processor()(quoted, next);
  const result = quoted.state.quotedAttachments as ProcessedAttachments;
  assert.deepEqual(await Promise.all(result.localMediaPaths.map((file) => readFile(file, 'utf8'))),
    ['picture', 'voice', 'document']);
  assert.match(result.voiceText, /你好/);
  assert.equal(download.mock.calls.length, 3);
});

it('归档文件丢失时用引用的新链接修复，之后继续复用修复的本地文件', async () => {
  const older = await stageFile('older.png', 'old');
  const newer = await stageFile('newer.png', 'repaired');
  download.mockResolvedValueOnce({ path: older }).mockResolvedValueOnce({ path: newer });
  await archiveIncomingAttachments(accountId)(context({ ref: originalRef, attachments: [image(expired)] }), next);
  const manifest = manifestPath(originalRef);
  await vi.waitFor(async () => assert.match(await readFile(manifest, 'utf8'), /"file"/));
  const [{ file }] = JSON.parse(await readFile(manifest, 'utf8')) as [{ file: string }];
  await unlink(path.join(path.dirname(manifest), file));

  const repair = context({ quote: quote(originalRef, refreshed) });
  await processor()(repair, next);
  assert.equal(await readFile(quotedFile(repair), 'utf8'), 'repaired');
  const later = context({ quote: quote(originalRef) });
  await processor()(later, next);
  assert.equal(await readFile(quotedFile(later), 'utf8'), 'repaired');
  assert.deepEqual(download.mock.calls.map(([opts]) => opts.url), [expired, refreshed]);
});
