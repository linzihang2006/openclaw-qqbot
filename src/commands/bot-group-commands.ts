import type { SlashCommand } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { GroupSlashCommandMode, QQBotGroupBehaviorConfig, ResolvedQQBotAccount } from '../types.js';
import { updateAccountConfig, checkCommandAuth, readLiveAccountConfig, syncAccountConfig } from './config-util.js';
import { resolveGroupSlashCommandMode } from '../config.js';

/** /bot-group-commands — 设置群聊斜杠命令识别模式 */
export function botGroupCommands(account: ResolvedQQBotAccount, getRuntime: () => PluginRuntime): SlashCommand {
  return {
    name: 'bot-group-commands',
    description: '设置群聊斜杠命令识别模式',
    scope: 'c2c',
    authorized: checkCommandAuth,
    usage: [
      '/bot-group-commands on          群聊正常识别斜杠命令',
      '/bot-group-commands off         群聊斜杠内容按普通文本处理',
      '/bot-group-commands admin-only  仅管理员 OpenID 可执行群聊命令',
      '/bot-group-commands             查看当前设置',
      '',
      'admin-only 使用 QQBot 明确授权名单中的 OpenID 判断管理员，不使用昵称或群名片。',
    ].join('\n'),
    handler: async (ctx) => {
      const arg = (Array.isArray(ctx.command.args) ? ctx.command.args.join(' ') : String(ctx.command.args ?? '')).trim().toLowerCase();
      const currentGroup = readLiveAccountConfig(account, getRuntime).group as QQBotGroupBehaviorConfig | undefined;
      const currentMode = resolveGroupSlashCommandMode(currentGroup?.slashCommandsAsText);
      const modeLabel = currentMode === 'on'
        ? '✅ 已开启'
        : currentMode === 'off'
          ? '❌ 已关闭'
          : '🔐 仅管理员';

      if (!arg) {
        return [
          `⌨️ 群聊命令识别：${modeLabel}`,
          '',
          '使用 <qqbot-cmd-input text="/bot-group-commands on" show="/bot-group-commands on"/> 开启',
          '使用 <qqbot-cmd-input text="/bot-group-commands off" show="/bot-group-commands off"/> 关闭',
          '使用 <qqbot-cmd-input text="/bot-group-commands admin-only" show="/bot-group-commands admin-only"/> 仅管理员',
        ].join('\n');
      }

      if (arg !== 'on' && arg !== 'off' && arg !== 'admin-only') {
        return '❌ 参数错误，请使用 on、off 或 admin-only\n\n示例：/bot-group-commands admin-only';
      }
      if (arg === currentMode) {
        return `⌨️ 群聊命令识别已经是 ${arg} 状态，无需操作`;
      }

      const configValue: GroupSlashCommandMode = arg === 'on'
        ? false
        : arg === 'off'
          ? true
          : 'admin-only';
      const error = await updateAccountConfig(account, getRuntime, (acfg) => {
        const group = acfg.group && typeof acfg.group === 'object'
          ? acfg.group as Record<string, unknown>
          : {};
        acfg.group = { ...group, slashCommandsAsText: configValue };
      });
      if (error) return error;

      syncAccountConfig(account, { group: { ...currentGroup, slashCommandsAsText: configValue } });

      return [
        `✅ 群聊命令识别已设置为 **${arg}**`,
        '',
        arg === 'on'
          ? '群成员发送的斜杠命令将进入正常命令处理。'
          : arg === 'off'
            ? '群聊斜杠内容将按普通文本处理，不执行命令。'
            : '仅管理员授权名单中的 OpenID 可以在群聊执行斜杠命令。',
      ].join('\n');
    },
  };
}
