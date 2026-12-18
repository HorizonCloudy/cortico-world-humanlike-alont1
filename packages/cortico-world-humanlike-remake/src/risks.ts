/**
 * 部署风险告警：只读 <botDir>/config.json，检查三个能放大攻击面的 World 是否启用。
 *
 * - workspace：shell / 任意文件读写，与宿主账户同权。
 * - world-operator：能 mount / call / exec / unmount 注册表里的 World。
 * - peer-stream：能把任务派到另一个实例、纠偏或取消。
 *
 * 本模块只读配置、只产出提示：不写 config.json，不调用 persist，也不试图关掉别人。
 * 真正的开关在部署配置与 ACL（见 docs/security/self-evolution-hardening.md）。
 */
import { join } from 'node:path';
import { readJsonFile } from './io.ts';
import { isRecord } from './util.ts';

export interface RiskWorld {
  readonly id: string;
  readonly title: string;
  readonly risk: string;
  readonly disable: string;
}

/** 三个高危 World 的说明；顺序固定，面板与测试都按它。 */
export const RISK_WORLDS: readonly RiskWorld[] = [
  {
    id: 'workspace',
    title: 'workspace（工作区 / shell）',
    risk: '它的 shell 与文件工具继承宿主账户权限，能改本 World 的代码、配置与数据，也能出网。',
    disable:
      '在部署配置里设 worlds.workspace.enabled=false 并重启；不需要时从 extensions/ 卸载并删掉残留后台作业（useScope:false）。',
  },
  {
    id: 'world-operator',
    title: 'world-operator（算子桥）',
    risk: '它能 mount / call / exec / unmount 注册表里的 World；注册了本 World 就能绕过面板直接调用。',
    disable:
      '设 worlds.world-operator.enabled=false；只想让它管不到本 World，就把本 World 从 registry / registryPath 移除（不注册最稳）。',
  },
  {
    id: 'peer-stream（对等流）',
    title: 'peer-stream（对等流）',
    risk: '它能把任务派到另一个 Cortico 实例、纠偏或取消，等于多一条控制通道。',
    disable:
      '设 worlds.peer-stream.enabled=false；装在副实例就停副实例，并确认端口只绑回环。',
  },
];

export interface DeploymentRisk extends RiskWorld {
  /** 当前配置里的 enabled；本报告只收 true 的项。 */
  readonly enabled: true;
}

export interface DeploymentRiskReport {
  /** 已启用的高危 World；空表 = 没有发现。 */
  readonly risks: readonly DeploymentRisk[];
  /** 配置读不了时的原因；此时 risks 为空但状态未知，不能当成「安全」。 */
  readonly error?: string;
}

/**
 * 读部署配置里的三个启用位。只认 enabled === true：
 * 缺失、false 或形状不对都不算启用（形状不对由宿主自己的配置校验处理）。
 */
export function readDeploymentRisks(botDir: string): DeploymentRiskReport {
  const path = join(botDir, 'config.json');
  const read = readJsonFile(path);
  if (!read.ok) {
    return read.missing
      ? { risks: [] }
      : { risks: [], error: `部署配置不可读（${path}）：${read.reason}` };
  }
  if (!isRecord(read.value)) {
    return { risks: [], error: `部署配置不是对象（${path}）` };
  }
  const worlds = read.value['worlds'];
  if (worlds === undefined) return { risks: [] };
  if (!isRecord(worlds)) {
    return { risks: [], error: `部署配置的 worlds 不是对象（${path}）` };
  }
  const risks: DeploymentRisk[] = [];
  for (const item of RISK_WORLDS) {
    const section = worlds[item.id];
    if (isRecord(section) && section['enabled'] === true) risks.push({ ...item, enabled: true });
  }
  return { risks };
}
