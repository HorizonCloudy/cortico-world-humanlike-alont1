/**
 * 看得见的事（real）预审实现：本机观察的授权门与最小真实观察。
 *
 * 旧 src/modules/real 直接读前台窗口、进程与宿主环境（不 import 根 src）。
 * 本壳的 ImplementationContext 不含窗口/进程访问能力，但 Node 运行时本身能读
 * 最少的系统事实。所以这里分清两件事：
 * - 两个工具都落在 C 级（local.window / local.env）：每次调用都要在面板单独确认，
 *   没有常驻授权。授权由壳在执行前判定，实现只在授权通过后被调用；
 * - real_env 只读 platform/arch/release 三项（不读主机名、用户名、环境变量值），
 *   如实回报；real_desk 没有可用的窗口/进程入口，明确说读不到，绝不假装看见，
 *   也不把 real_env 的事实说成桌面观察。
 *
 * 读取范围仍以当前授权为准：新增任何本机字段都要同时更新共享实现表的权限。
 */
import { arch, platform, release } from 'node:os';
import type { ImplementationContext, ImplementationResult, RegisteredImplementation } from '../registry.ts';
import { permissionsOf } from './shared.ts';

const DESK_UNAVAILABLE =
  '读不到：当前壳入口没有提供窗口或进程观察能力，没有读取任何窗口、进程或环境信息，也不猜。';

/** 两个工具只差 id、说明与读取动作；权限清单一律从共享实现表取。 */
function realTool(
  id: string,
  description: string,
  run: (args: Readonly<Record<string, unknown>>, ctx: ImplementationContext) => Promise<ImplementationResult>,
): RegisteredImplementation {
  return { id, description, permissions: permissionsOf(id), run };
}

export const REAL_DESK: RegisteredImplementation = realTool(
  'builtin.real_desk',
  '看一眼对方桌面前台窗口与进程名（只读、不截屏）。需要 C 级逐次授权；当前入口没有窗口/进程观察能力时如实说读不到。',
  async () => ({ text: DESK_UNAVAILABLE, failed: true }),
);

export const REAL_ENV: RegisteredImplementation = realTool(
  'builtin.real_env',
  '看一眼宿主所在的本机环境（系统、架构、内核版本三项；不读主机名、用户名或环境变量值）。需要 C 级逐次授权。',
  async () => ({
    text: [
      `本机环境（只读）：系统 ${platform()}，架构 ${arch()}，内核 ${release()}。`,
      '只读这三项：不读窗口、进程、主机名、用户名或环境变量的值，也不写任何状态。',
    ].join('\n'),
  }),
);
