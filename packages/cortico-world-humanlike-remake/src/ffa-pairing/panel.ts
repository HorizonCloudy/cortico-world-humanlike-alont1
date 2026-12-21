/**
 * ffa-pairing 面板的 RPC 分派：只做参数闸与转发。
 *
 * - begin / poll 每次都要显式同意（args[0] === true），不沿用上次同意；
 * - confirm 也要显式确认，真正的写入在 FfaPairing.confirm；
 * - confirm / release 会写宿主密钥，因此和其它面板写操作过同一道写权闸；
 * - 回执只含身份、到期与说明，不含令牌、pollingSecret 或 adminKey。
 */
import type { FfaPairing } from './pairing.ts';
import { FfaPairingError } from './types.ts';

/** 面板侧端口：写权闸由 World 注入，面板本身不知道写权从哪来。 */
export interface FfaPairingPanelPorts {
  readonly assertWritable?: () => void;
}

function requireConsent(method: string, args: readonly unknown[]): void {
  if (args[0] !== true) {
    throw new FfaPairingError(
      'consent_required',
      `${method} 需要显式同意联网：在面板里勾选同意后再试。`,
    );
  }
}

/** FFA 配对面板的五个方法。分派就在下面，名单与它一一对应。 */
export const FFA_PAIRING_PANEL_METHODS = [
  'status',
  'begin',
  'poll',
  'confirm',
  'release',
] as const;

export async function invokeFfaPairing(
  pairing: FfaPairing,
  method: string,
  args: readonly unknown[],
  ports: FfaPairingPanelPorts = {},
): Promise<unknown> {
  switch (method) {
    case 'status':
      return pairing.status();
    case 'begin':
      requireConsent('begin', args);
      return pairing.begin();
    case 'poll':
      requireConsent('poll', args);
      return pairing.poll();
    case 'confirm':
      ports.assertWritable?.();
      return pairing.confirm(args[0] === true);
    case 'release':
      ports.assertWritable?.();
      return pairing.release();
    default:
      throw new FfaPairingError('unknown_method', `未知的 FFA 配对面板方法：${method}`);
  }
}
