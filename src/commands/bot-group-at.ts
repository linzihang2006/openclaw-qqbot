import type { SlashCommand } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ResolvedQQBotAccount } from '../types.js';
import { updateAccountConfig, checkCommandAuth, readLiveAccountConfig, syncAccountConfig } from './config-util.js';

/** /bot-group-at — 开关群聊回复自动 @ 发送者 */
export function botGroupAt(account: ResolvedQQBotAccount, getRuntime: () => PluginRuntime): SlashCommand {
  return {
    name: 'bot-group-at',
    description: '开关群聊回复自动 @ 发送者',
    scope: 'c2c',
    authorized: checkCommandAuth,
    usage: [
      '/bot-group-at on   开启群聊回复自动 @',
      '/bot-group-at off  关闭自动 @（引用仍会保留）',
      '/bot-group-at      查看当前设置',
      '',
      '默认开启。关闭后，机器人引用群消息时不会再被适配器自动添加 @。',
      '机器人主动输出的 @ 不受此开关影响。',
    ].join('\n'),
    handler: async (ctx) => {
      const arg = (Array.isArray(ctx.command.args) ? ctx.command.args.join(' ') : String(ctx.command.args ?? '')).trim().toLowerCase();
      const currentOn = readLiveAccountConfig(account, getRuntime).autoMention !== false;

      if (!arg) {
        return [
          `🔔 群聊自动 @：${currentOn ? '✅ 已开启' : '❌ 已关闭'}`,
          '',
          '使用 <qqbot-cmd-input text="/bot-group-at on" show="/bot-group-at on"/> 开启',
          '使用 <qqbot-cmd-input text="/bot-group-at off" show="/bot-group-at off"/> 关闭',
        ].join('\n');
      }

      if (arg !== 'on' && arg !== 'off') {
        return '❌ 参数错误，请使用 on 或 off\n\n示例：/bot-group-at on';
      }

      const wantOn = arg === 'on';
      if (wantOn === currentOn) {
        return `🔔 群聊自动 @ 已经是${wantOn ? '开启' : '关闭'}状态，无需操作`;
      }

      const error = await updateAccountConfig(account, getRuntime, (acfg) => {
        acfg.autoMention = wantOn;
      });
      if (error) return error;

      syncAccountConfig(account, { autoMention: wantOn });

      return [
        `✅ 群聊自动 @ 已${wantOn ? '开启' : '关闭'}`,
        '',
        wantOn
          ? '适配器会在群聊回复中自动 @ 消息发送者。'
          : '适配器不再自动 @；引用回复仍会保留。',
      ].join('\n');
    },
  };
}
