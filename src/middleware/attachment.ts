/**
 * 入站附件处理中间件
 *
 * 处理入站消息中的语音/图片/视频附件，以及被引用消息的附件：
 * - 语音：下载 → SILK转WAV → STT转文字 → 写入 ctx.state.processedAttachments
 * - 图片：下载到本地（失败时回退 URL）
 * - 被引用消息的附件：优先读取原消息的本地归档，单独写入 ctx.state.quotedAttachments
 * - 其他：标记为附件描述
 *
 * 插入位置：quoteRef 之后、envelopeFormatter 之前
 *
 * ctx.state.processedAttachments 只描述当前消息的附件；被引用消息的附件放在 ctx.state.quotedAttachments。
 */
import * as path from 'node:path';
import type { MiddlewareContext, ResolvedQuote } from '@tencent-connect/qqbot-nodejs';
import {
  convertSilkToWav,
  isVoiceAttachment,
} from '@tencent-connect/qqbot-nodejs/protocol';
import type { MessageAttachment } from '../types.js';
import { transcribeAudio, resolveSTTConfig } from '../utils/stt.js';
import { formatVoiceText, formatDuration, type VoiceTranscript, type TranscriptSource } from '../utils/voice-text.js';
import { getAdapters } from '../adapter/resolve.js';
import {
  enqueueMediaArchive,
  mediaArchiveKey,
  normalizeMediaUrl,
  prepareMessageMedia,
  type PreparedAttachment,
} from '../features/inbound-media-archive.js';

export { formatVoiceText, formatDuration };
export type { VoiceTranscript, TranscriptSource };

/** 处理后的附件结果（写入 ctx.state.processedAttachments） */
export interface ProcessedAttachments {
  voiceText: string;
  imageUrls: string[];
  otherInfo: string;
  transcripts: VoiceTranscript[];
  /** 下载到本地的媒体路径（图片 + 语音，供 AI 引用） */
  localMediaPaths: string[];
  /** 对应 localMediaPaths 的 MIME type */
  localMediaTypes: string[];
  /** 远端 URL 列表（下载失败时的回退） */
  remoteMediaUrls: string[];
}

interface AttachmentMiddlewareOptions {
  accountId?: string;
  /** 获取 runtime */
  getRuntime: () => any;
}

interface ReceivedAttachments {
  key?: string;
  attachments: MessageAttachment[];
}

function receivedAttachments(ctx: MiddlewareContext, accountId?: string): ReceivedAttachments {
  const message = ctx.message;
  const attachments = message.attachments?.slice() ?? [];
  return {
    key: attachments.length ? mediaArchiveKey(accountId, ctx.replyTarget, message.msgIdx || message.messageId) : undefined,
    attachments,
  };
}

/**
 * 附件处理中间件
 *
 * SDK ctx 已提供 log 和 accountId，只需传入配置获取函数。
 */
export function attachmentProcessor(opts: AttachmentMiddlewareOptions) {
  return async (ctx: MiddlewareContext, next: () => Promise<void>) => {
    const quote = ctx.state.quote as ResolvedQuote | undefined;
    const merged = ctx.state.mergedMessages as MiddlewareContext[] | undefined;
    const current = ctx.state.receivedAttachments as ReceivedAttachments | undefined;
    const received = merged
      ? merged.flatMap((message) => (message.state.receivedAttachments as ReceivedAttachments | undefined) ?? [])
      : [current ?? receivedAttachments(ctx, opts.accountId)].filter((item) => item.attachments.length);

    if (received.length || quote) {
      const log = ctx.log;
      const currentUrls = new Set(received.flatMap((item) => item.attachments.map((a) => normalizeMediaUrl(a.url))));
      const [currentMedia, quotedMedia] = await Promise.all([
        Promise.all(received.map((item) =>
          prepareMessageMedia(item.key, item.attachments, false, log))),
        quote
          ? prepareMessageMedia(
            mediaArchiveKey(opts.accountId, ctx.replyTarget, quote.refKey),
            resolveQuotedAttachments(quote, currentUrls), true, log,
          )
          : [],
      ]);
      const currentItems = currentMedia.flat();
      if (!currentItems.length && !quotedMedia.length) {
        await next();
        return;
      }

      const runtime = opts.getRuntime();
      const adapters = getAdapters(runtime);
      const cfg = (adapters.getConfig?.() ?? {}) as Record<string, unknown>;
      const [processed, quotedResult] = await Promise.all([
        processAttachments(currentItems, cfg, log),
        processAttachments(quotedMedia, cfg, log),
      ]);

      // 当前消息附件与被引用消息附件分别存放，互不混入
      if (hasContent(processed)) {
        ctx.state.processedAttachments = processed;
      }
      if (hasContent(quotedResult)) {
        ctx.state.quotedAttachments = quotedResult;
      }
    }

    await next();
  };
}

// ── 被引用消息的附件 ──

/**
 * 取出被引用消息的附件（QQ 随引用事件推送的 msg_elements）。
 * 图片、语音、文件/视频都保留，交给 processAttachments 按当前消息附件同样的方式处理；
 * 只取带 URL 的附件。
 */
export function resolveQuotedAttachments(
  quote: ResolvedQuote | undefined,
  excludeUrls: Set<string> = new Set<string>(),
): MessageAttachment[] {
  if (!quote) return [];

  const result: MessageAttachment[] = [];
  for (const att of quote.attachments ?? []) {
    const url = normalizeMediaUrl(att.url);
    if (!url || excludeUrls.has(url)) continue;
    result.push({
      content_type: att.contentType || 'application/octet-stream',
      url,
      ...(att.filename ? { filename: att.filename } : {}),
      ...(att.asrText ? { asr_refer_text: att.asrText } : {}),
    });
    excludeUrls.add(url);
  }

  return result;
}

function hasContent(result: ProcessedAttachments): boolean {
  return !!result.voiceText || result.imageUrls.length > 0 || !!result.otherInfo || result.localMediaPaths.length > 0;
}

/**
 * 访问控制放行后，在后台按原消息归档附件。保留原始附件列表，避免旧宿主合并消息时混入其他消息的附件。
 */
export function archiveIncomingAttachments(accountId: string) {
  return async (ctx: MiddlewareContext, next: () => Promise<void>) => {
    if (ctx.message.attachments?.length) {
      const received = receivedAttachments(ctx, accountId);
      ctx.state.receivedAttachments = received;
      if (received.key) enqueueMediaArchive(received.key, received.attachments, ctx.log);
    }

    await next();
  };
}

// ── 核心处理逻辑 ──

type Log = { info: (m: string) => void; error: (m: string) => void; debug?: (m: string) => void };

async function processAttachments(
  attachments: PreparedAttachment[],
  cfg: Record<string, unknown>,
  log?: Log,
): Promise<ProcessedAttachments> {
  const sttCfg = resolveSTTConfig(cfg);
  const audioPolicy = resolveAudioPolicy(cfg);

  const imageUrls: string[] = [];
  const otherParts: string[] = [];
  const transcripts: VoiceTranscript[] = [];
  const localMediaPaths: string[] = [];
  const localMediaTypes: string[] = [];
  const remoteMediaUrls: string[] = [];

  const tasks = attachments.map(async (item) => {
    const { source, localPath } = item;
    const url = normalizeMediaUrl(source.url);
    if (isVoiceAttachment(source)) {
      const transcript = await processVoiceAttachment(item, sttCfg, audioPolicy, log);
      return { type: 'voice' as const, transcript, contentType: source.content_type };
    }
    if (source.content_type?.startsWith('image/') && (localPath || url)) {
      return { type: 'image' as const, localPath, url, contentType: source.content_type };
    }
    return { type: 'other' as const, localPath, filename: source.filename ?? source.content_type };
  });

  const results = await Promise.all(tasks);

  // 按原始顺序收集结果
  for (const result of results) {
    if (result.type === 'image') {
      if (result.localPath) {
        imageUrls.push(result.localPath);
        localMediaPaths.push(result.localPath);
        localMediaTypes.push(result.contentType);
      } else {
        imageUrls.push(result.url);
        remoteMediaUrls.push(result.url);
      }
    } else if (result.type === 'voice') {
      transcripts.push(result.transcript);
      if (result.transcript.localPath) {
        localMediaPaths.push(result.transcript.localPath);
        localMediaTypes.push(path.extname(result.transcript.localPath).toLowerCase() === '.wav'
          ? 'audio/wav' : result.contentType || 'application/octet-stream');
      } else if (result.transcript.remoteUrl) {
        remoteMediaUrls.push(result.transcript.remoteUrl);
      }
    } else if (result.type === 'other') {
      if (result.localPath) {
        otherParts.push(`[Attachment: ${result.localPath}]`);
        localMediaPaths.push(result.localPath);
        localMediaTypes.push('application/octet-stream');
      } else {
        otherParts.push(`[Attachment: ${result.filename}]`);
      }
    }
  }

  return {
    voiceText: formatVoiceText(transcripts),
    imageUrls,
    otherInfo: otherParts.join('\n'),
    transcripts,
    localMediaPaths,
    localMediaTypes,
    remoteMediaUrls,
  };
}

// ── 语音处理 ──

async function processVoiceAttachment(
  item: PreparedAttachment,
  sttCfg: ReturnType<typeof resolveSTTConfig>,
  audioPolicy: AudioPolicyResolved,
  log?: Log,
): Promise<VoiceTranscript> {
  const att = item.source;
  const asrReferText = att.asr_refer_text?.trim() || undefined;
  // 远端 URL 兜底：优先 wav_url，其次原始 url
  const remoteUrl = normalizeMediaUrl(att.voice_wav_url) || normalizeMediaUrl(att.url) || undefined;

  // STT 未配置：直接走 ASR / fallback
  if (!sttCfg) {
    if (asrReferText) {
      log?.debug?.(`Voice: using asr_refer_text (STT not configured)`);
      return { text: asrReferText, source: 'asr', asrReferText, remoteUrl, localPath: item.localPath };
    }
    return {
      text: '[Voice message - transcription unavailable]',
      source: 'fallback',
      asrReferText,
      remoteUrl,
      localPath: item.localPath,
    };
  }

  let localPath = item.localPath;
  let duration: number | undefined;

  try {
    const ext = localPath ? path.extname(localPath).toLowerCase() : '';
    if (localPath && !item.wav && ext !== '.wav' && !audioPolicy.sttDirectFormats.includes(ext)) {
      const wavResult = await convertSilkToWav(localPath);
      if (wavResult) {
        localPath = wavResult.wavPath;
        duration = wavResult.duration / 1000;
        log?.debug?.(`Voice: SILK→WAV (${formatDuration(duration)})`);
      }
    }
  } catch (err) {
    log?.error(`Voice conversion failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (localPath) {
    try {
      const transcript = await transcribeAudio(localPath, cfg2stt(sttCfg));
      if (transcript) {
        log?.debug?.(`Voice STT: ${transcript.slice(0, 80)}...`);
        return { text: transcript, source: 'stt', duration, localPath, remoteUrl, asrReferText };
      }
    } catch (err) {
      log?.error(`Voice STT failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (asrReferText) {
    return { text: asrReferText, source: 'asr', duration, localPath, remoteUrl, asrReferText };
  }

  return {
    text: '[Voice message - transcription failed]',
    source: 'fallback',
    duration,
    localPath,
    remoteUrl,
    asrReferText,
  };
}

// ── 配置 ──

interface AudioPolicyResolved {
  sttDirectFormats: string[];
  uploadDirectFormats: string[];
  transcodeEnabled: boolean;
}

function resolveAudioPolicy(cfg: Record<string, unknown>): AudioPolicyResolved {
  const channels = cfg.channels as Record<string, unknown> | undefined;
  const qqbot = channels?.qqbot as Record<string, unknown> | undefined;
  const policy = qqbot?.audioFormatPolicy as Record<string, unknown> | undefined;

  return {
    sttDirectFormats: normalizeFormats((policy?.sttDirectFormats as string[]) ?? []),
    uploadDirectFormats: normalizeFormats(
      (policy?.uploadDirectFormats as string[]) ??
      (qqbot?.voiceDirectUploadFormats as string[]) ??
      ['.wav', '.mp3', '.silk'],
    ),
    transcodeEnabled: (policy?.transcodeEnabled as boolean) !== false,
  };
}

function normalizeFormats(formats: string[]): string[] {
  return formats.map((f) => {
    const lower = f.toLowerCase().trim();
    return lower.startsWith('.') ? lower : `.${lower}`;
  });
}

function cfg2stt(sttCfg: NonNullable<ReturnType<typeof resolveSTTConfig>>): Record<string, unknown> {
  return { channels: { qqbot: { stt: sttCfg } } };
}
