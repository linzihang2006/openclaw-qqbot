import type { SlashCommand } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ResolvedQQBotAccount } from '../types.js';
import { checkCommandAuth, readLiveAccountConfig, syncAccountConfig, updateAccountConfig } from './config-util.js';

/** /bot-quote — 查询或切换当前账号的自动引用 */
export function botQuote(account: ResolvedQQBotAccount, getRuntime: () => PluginRuntime): SlashCommand {
  return {
    name: 'bot-quote',
    description: '查询或切换当前账号的自动引用',
    scope: 'c2c',
    authorized: checkCommandAuth,
    usage: [
      '/bot-quote      查看自动引用状态',
      '/bot-quote on   开启自动引用',
      '/bot-quote off  关闭自动引用',
      '',
      '仅限授权管理员在 QQ 私聊中使用。此设置不影响群聊自动 @。',
    ].join('\n'),
    handler: async (ctx) => {
      const arg = (Array.isArray(ctx.command.args) ? ctx.command.args.join(' ') : String(ctx.command.args ?? '')).trim().toLowerCase();
      if (arg && arg !== 'on' && arg !== 'off') {
        return '❌ 参数错误，请使用 on 或 off。示例：/bot-quote on';
      }

      const currentOn = readLiveAccountConfig(account, getRuntime).autoQuote === true;
      if (!arg) {
        return [
          `💬 自动引用：${currentOn ? '✅ 已开启' : '❌ 已关闭'}`,
          '使用 <qqbot-cmd-input text="/bot-quote on" show="/bot-quote on"/> 开启',
          '使用 <qqbot-cmd-input text="/bot-quote off" show="/bot-quote off"/> 关闭',
        ].join('\n');
      }

      const wantOn = arg === 'on';
      if (wantOn === currentOn) {
        return `💬 自动引用已${wantOn ? '开启' : '关闭'}，无需操作。`;
      }

      const error = await updateAccountConfig(account, getRuntime, (config) => {
        config.autoQuote = wantOn;
      });
      if (error) return error;

      syncAccountConfig(account, { autoQuote: wantOn });
      return `✅ 自动引用已${wantOn ? '开启' : '关闭'}。自动 @ 设置不变。`;
    },
  };
}
