/**
 * 把预览结果排版成工具回传文本。只做排版，不做判断。
 *
 * 文案口径：
 * - 包级 always 叫「常驻导航」，不叫模块（GLOSSARY）。
 * - 近似 token 沿用旧世界养成台的字节 / 2.2 估算，不是壳的能力。
 * - 每条成本都带字节数，方便用 Buffer.byteLength 复算。
 */
import { INJECTION_DELIVERY, SKIP_REASON_TEXT } from 'humanlike-playbook-schema';
import type { InjectionChannel, UiRenderNode } from 'humanlike-playbook-schema';
import type {
  ChannelCost,
  FactsView,
  InjectionEntry,
  InjectionSource,
  PlanPreview,
  PreviewSuccess,
  TextCost,
} from './preview.ts';

const CHANNEL_LABEL: Record<InjectionChannel, string> = {
  static_prefix: '静态前缀',
  turn_event: '当轮事件附注',
  tool_receipt: '工具回执',
};

const SCOPE_TITLE: Record<PlanPreview['scope'], string> = {
  static_prefix: '静态前缀（开包时组装，同一启用期内逐字节不变）',
  turn: '当轮（事件附注与按需回执）',
};

/** 成本口径的唯一文案：字节数 ÷ 2.2 是旧世界养成台的估算。 */
const SIZE = (cost: TextCost): string =>
  `${cost.chars} 字符 / ${cost.bytes} 字节 ≈ ${cost.approxTokens} tokens`;

/** 来源是判别联合：模块给 id，包级 always 给常驻导航的名字。 */
function sourceLabel(source: InjectionSource): string {
  switch (source.kind) {
    case 'module':
      return `模块 ${source.moduleId}`;
    case 'playbook_always':
      return '常驻导航（包级 always，不属于任何模块）';
  }
}

function summarize(text: string, limit = 60): string {
  const first = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '');
  if (first === undefined) return '';
  const points = [...first];
  return points.length <= limit ? first : `${points.slice(0, limit).join('')}…`;
}

/** 只影响排版：去掉正文末尾的换行，免得多出一行缩进空白；成本仍按注入原文计算。 */
const indented = (text: string): string =>
  text
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');

function entryLines(entry: InjectionEntry): string[] {
  const head = `  [${entry.channel}] ${SIZE(entry)}`;
  if (entry.delivery === 'on_demand') {
    return [
      `${head}（按需，不计入自动注入）`,
      `    摘要：${summarize(entry.text)}`,
      `    按需返回提示词全文（${entry.chars} 字符）；工具返回正文未计入。`,
    ];
  }
  return [`${head}（自动注入）`, indented(entry.text)];
}

function factsLine(facts: FactsView): string {
  const part = (label: string, values: readonly string[]): string =>
    `${label}：${values.length === 0 ? '（无）' : values.join('、')}`;
  return [
    part('触发词', facts.triggers),
    part('停用', facts.disabled),
    part('未授权', facts.unauthorized),
  ].join('；');
}

function planLines(plan: PlanPreview): string[] {
  const lines = [`${SCOPE_TITLE[plan.scope]}：挂载 ${plan.mounted.length} 个模块`];
  lines.push(`  事实：${factsLine(plan.facts)}`);
  for (const item of plan.mounted) {
    const priority = item.priority === null ? '未声明' : String(item.priority);
    lines.push(`- ${item.id}（通道：${item.channels.join('、')}；优先级：${priority}）`);
    if (item.moduleEntries.length === 0) {
      lines.push('    （本次规划没有可注入正文的通道）');
    }
    for (const entry of item.moduleEntries) lines.push(...entryLines(entry));
  }
  if (plan.skipped.length === 0) {
    lines.push('  跳过：无');
  } else {
    lines.push(`  跳过：${plan.skipped.length} 个模块`);
    for (const item of plan.skipped) {
      lines.push(`  - ${item.id}：${SKIP_REASON_TEXT[item.reason]}（${item.reason}）`);
    }
  }
  if (plan.conflicts.length === 0) {
    lines.push('  冲突：无');
  } else {
    lines.push(`  冲突：${plan.conflicts.length} 组`);
    for (const conflict of plan.conflicts) lines.push(`  - ${conflict.message}`);
  }
  return lines;
}

function channelLine(channel: ChannelCost): string {
  const delivery =
    INJECTION_DELIVERY[channel.channel] === 'on_demand' ? '按需，不计入自动注入' : '自动注入';
  return `- ${channel.channel}（${CHANNEL_LABEL[channel.channel]}）：${channel.entries} 条，${SIZE(channel)}（${delivery}）`;
}

/** 声明式界面的一层节点：只排版模型里的文本与计数，不渲染任何内容。 */
function uiNodeLines(node: UiRenderNode, depth: number): string[] {
  const pad = '    '.repeat(depth);
  const parts = [`${node.type}${node.title === undefined ? '' : ` ${node.title}`}`];
  if (node.text !== undefined) parts.push(`「${node.text}」`);
  if (node.valueText !== undefined) parts.push(`= ${node.valueText}`);
  if (node.percent !== undefined) parts.push(`${node.percent}%`);
  if (node.gridColumns !== undefined) parts.push(`${node.gridColumns} 列`);
  if (node.rows !== undefined) parts.push(`${node.rows.length} 行`);
  if (node.page !== undefined) {
    parts.push(
      `每页 ${node.page.pageSize}，共 ${node.page.total} 行 / ${node.page.pages} 页${node.page.capped ? '（已截断）' : ''}`,
    );
  }
  if (node.action !== undefined) parts.push(`动作 ${node.action}`);
  if (node.target !== undefined) parts.push(`目标 ${node.target}`);
  if (node.field !== undefined) parts.push(`字段 ${node.field}`);
  if (node.options !== undefined) parts.push(`选项 ${node.options.join(' / ') || '无'}`);
  if (node.fields !== undefined) {
    parts.push(`字段 ${node.fields.map((field) => `${field.name}:${field.type}`).join(' / ') || '无'}`);
  }
  if (node.variant !== undefined) parts.push(`样式 ${node.variant}`);
  if (node.tone !== undefined) parts.push(`色调 ${node.tone}`);
  if (node.confirmLabel !== undefined) parts.push(`确认按钮 ${node.confirmLabel}`);
  if (node.note !== undefined) parts.push(node.note);
  const lines = [`${pad}- ${parts.join(' ')}`];
  for (const child of node.children ?? []) lines.push(...uiNodeLines(child, depth + 1));
  for (const tab of node.tabs ?? []) {
    lines.push(`${pad}  [标签] ${tab.title}`);
    for (const child of tab.children) lines.push(...uiNodeLines(child, depth + 2));
  }
  for (const section of node.sections ?? []) {
    lines.push(`${pad}  [段] ${section.title}`);
    for (const child of section.children) lines.push(...uiNodeLines(child, depth + 2));
  }
  return lines;
}

/** 把预览结果渲染成工具回传文本。 */
export function renderPreview(result: PreviewSuccess): string {
  const lines: string[] = [];
  lines.push(`预览：包 ${result.playbook.id}@${result.playbook.version}`);
  lines.push('');

  lines.push(...planLines(result.staticPrefix));
  if (result.alwaysPrompt !== undefined) {
    lines.push(`- ${sourceLabel(result.alwaysPrompt.source)}`);
    lines.push(...entryLines(result.alwaysPrompt));
  }
  lines.push('');

  lines.push(...planLines(result.turn));
  lines.push('');

  if (result.state.length > 0) {
    lines.push(`状态声明（${result.state.length} 条；模拟值只演示类型与范围，动作在 #53 接入）：`);
    for (const item of result.state) {
      const range =
        item.type === 'number'
          ? `范围 ${item.min ?? '-∞'}–${item.max ?? '∞'}`
          : item.type === 'enum'
            ? `取值 ${item.values?.join('、') ?? '（无）'}`
            : '无范围';
      lines.push(
        `- ${item.moduleId}/${item.name}：类型 ${item.type}；默认 ${JSON.stringify(item.default)}；${range}；` +
          `作用域 ${item.scopeText}${item.panel ? '' : '（面板隐藏）'}` +
          `${item.retentionDays === undefined ? '' : `；保留 ${item.retentionDays} 天`}`,
      );
      lines.push(`    模拟值：${JSON.stringify(item.simulated)}（${item.simulatedNote}）`);
    }
    lines.push('');
  }

  if (result.tools.length > 0) {
    lines.push(`声明式工具（${result.tools.length} 个；只校验与预览，不执行包内任何代码）：`);
    for (const item of result.tools) {
      lines.push(`- ${item.moduleId}/${item.id}：${item.description}`);
      lines.push(`    权限：${item.permissions.length === 0 ? '无' : item.permissions.join('、')}`);
      lines.push(
        `    参数：${
          item.parameters.length === 0
            ? '无'
            : item.parameters
                .map(
                  (parameter) =>
                    `${parameter.name}: ${parameter.type}${parameter.required ? '（必填）' : ''}`,
                )
                .join('、')
        }`,
      );
      lines.push(
        `    动作：${
          item.actions.length === 0
            ? '无'
            : item.actions
                .map((action) =>
                  action.type === 'expression'
                    ? `expression（${action.permission}）`
                    : `${action.type} ${action.state ?? ''}（${action.permission}）`,
                )
                .join('、')
        }`,
      );
      if (item.result !== undefined) lines.push(`    结果模板：${item.result}`);
      const refs = [
        ...item.resultRefs.states.map((name) => `state.${name}`),
        ...item.resultRefs.inputs.map((name) => `input.${name}`),
      ];
      if (refs.length > 0) lines.push(`    模板引用：${refs.join('、')}`);
    }
    lines.push('');
  }

  if (result.ui.length > 0) {
    lines.push(`声明式界面（${result.ui.length} 个模块；与壳共用同一份校验器与渲染模型）：`);
    for (const item of result.ui) {
      lines.push(
        `- ${item.moduleId}${item.title === undefined ? '' : `：${item.title}`}（动作：${item.actions.join('、') || '无'}）`,
      );
      lines.push(...uiNodeLines(item.model.root, 1));
      for (const note of item.model.notes) lines.push(`    ${note}`);
    }
    lines.push('');
  }

  if (result.events.length > 0) {
    lines.push(`模块事件（${result.events.length} 个模块；只在壳内流转，不进宿主事件库）：`);
    for (const item of result.events) {
      for (const emit of item.emits) {
        lines.push(
          `- ${item.moduleId} 发出 ${emit.name}：字段 ${
            emit.fields.length === 0
              ? '无'
              : emit.fields
                  .map(
                    (field) =>
                      `${field.name}:${field.detail}${field.required ? '（必填）' : ''}`,
                  )
                  .join('、')
          }`,
        );
      }
      for (const handler of item.handlers) {
        lines.push(
          `- ${item.moduleId} 接收 ${handler.event}：规则 ${handler.rules.join('、') || '无'}；内联动作 ${handler.actions}`,
        );
      }
      if (item.limits !== undefined) {
        lines.push(
          `- ${item.moduleId} 事件上限：${Object.entries(item.limits)
            .map(([key, value]) => `${key}=${value}`)
            .join('、')}`,
        );
      }
    }
    lines.push('');
  }

  lines.push(
    '成本（字符按 Unicode 码点；近似 token = round(UTF-8 字节数 / 2.2)，沿用旧世界养成台的估算，不是壳的能力）：',
  );
  for (const channel of result.channels) lines.push(channelLine(channel));
  lines.push(
    `- 合计：自动 ${SIZE(result.total.auto)}；按需 ${SIZE(result.total.onDemand)}；总计 ${SIZE(result.total.all)}`,
  );
  lines.push('');

  lines.push('基线（即使没有模块挂载也要付）：');
  lines.push(
    `- 目录：${SIZE(result.baseline.catalog)}（全部模块声明逐行列出 id、when、unless、通道、优先级、冲突组、prompt、工具）`,
  );
  lines.push(`- list 回执：${SIZE(result.baseline.list)}（当前可用能力清单）`);
  lines.push(`- 冷启动：不估算（${result.baseline.coldStart.note}）`);

  if (result.notes.length > 0) {
    lines.push('', '说明：');
    for (const note of result.notes) lines.push(`- ${note}`);
  }
  return lines.join('\n');
}
