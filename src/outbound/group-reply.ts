/** 新版 QQ Markdown 用户 mention 标签。 */
export function formatQQBotUserMention(senderId: string): string {
  return `<qqbot-at-user id="${senderId.trim()}" />`;
}

/** 判断正文是否已经 mention 指定用户（兼容新旧协议）。 */
export function hasQQBotUserMention(text: string, senderId: string): boolean {
  const normalizedSenderId = senderId.trim();
  if (!normalizedSenderId) return false;
  const escapedSenderId = escapeRegex(normalizedSenderId);
  const mentionPattern = new RegExp(
    `(?:<@!?${escapedSenderId}>|<qqbot-at-user\\s+id=["']${escapedSenderId}["']\\s*\\/?>)`,
    'i',
  );
  return mentionPattern.test(text);
}

/** 按需为群聊回复添加发送者 mention，并避免重复 @。 */
export function prepareGroupReplyText(text: string, senderId: string, enabled: boolean): string {
  if (!enabled || !senderId.trim() || hasQQBotUserMention(text, senderId)) return text;
  return `${formatQQBotUserMention(senderId)}\n\n${text}`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
