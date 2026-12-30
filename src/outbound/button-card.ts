import type { InlineKeyboard } from '@tencent-connect/qqbot-nodejs';

export const QQBOT_PAYLOAD_PREFIX = 'QQBOT_PAYLOAD:';
export const BUTTON_CARD_CONTENT_LIMIT = 5000;

export interface ButtonCardPayload {
  content: string;
  keyboard: InlineKeyboard;
  quote: boolean;
  mention: boolean;
}

/** 解析并校验结构化 button_card；非 button_card 文本返回 null。 */
export function parseButtonCardPayload(text: string): ButtonCardPayload | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(QQBOT_PAYLOAD_PREFIX)) return null;

  const json = trimmed.slice(QQBOT_PAYLOAD_PREFIX.length).trim();
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch (err) {
    throw new Error(`invalid QQBOT_PAYLOAD JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  return normalizeButtonCardPayload(payload);
}

/** 校验对象并生成 QQ inline keyboard。 */
export function normalizeButtonCardPayload(payload: unknown): ButtonCardPayload | null {
  if (!payload || typeof payload !== 'object' || (payload as any).type !== 'button_card') {
    return null;
  }

  const input = payload as Record<string, unknown>;
  const content = typeof input.content === 'string' ? input.content.trim() : '';
  if (!content) throw new Error('button_card payload requires non-empty content');
  if (content.length > BUTTON_CARD_CONTENT_LIMIT) {
    throw new Error(`button_card content exceeds ${BUTTON_CARD_CONTENT_LIMIT} characters`);
  }

  if (!Array.isArray(input.buttons) || input.buttons.length < 1 || input.buttons.length > 5) {
    throw new Error('button_card buttons must contain 1-5 rows');
  }

  const rows = input.buttons.map((row, rowIndex) => {
    if (!Array.isArray(row) || row.length < 1 || row.length > 5) {
      throw new Error(`button_card row ${rowIndex + 1} must contain 1-5 buttons`);
    }

    return {
      buttons: row.map((button, buttonIndex) => {
        if (!button || typeof button !== 'object') {
          throw new Error(`button_card button ${rowIndex + 1}.${buttonIndex + 1} must be an object`);
        }
        const item = button as Record<string, unknown>;
        const label = typeof item.label === 'string' ? item.label.trim() : '';
        const command = typeof item.command === 'string' ? item.command.trim() : '';
        if (!label || label.length > 20) {
          throw new Error(`button_card button ${rowIndex + 1}.${buttonIndex + 1} label must contain 1-20 characters`);
        }
        if (!command || command.length > 128) {
          throw new Error(`button_card button ${rowIndex + 1}.${buttonIndex + 1} command must contain 1-128 characters`);
        }

        return {
          id: `button_card_${rowIndex}_${buttonIndex}`,
          render_data: {
            label,
            visited_label: label,
            style: item.style === 1 ? 1 : 0,
          },
          action: {
            type: 2,
            data: command,
            enter: true,
            permission: { type: 2 },
          },
        };
      }),
    };
  });

  return {
    content,
    keyboard: { content: { rows } } as InlineKeyboard,
    quote: input.quote !== false,
    mention: input.mention !== false,
  };
}
