/**
 * 模型家族：同一家族的写法毛病高度相似，样本可以共享；
 * 完整模型名另存进档案的 modelNames 做记录。
 *
 * 认不出时落到通用家族（不猜）。通用家族不参与匹配，单独一份，
 * 不在匹配表里放一条永远命中的死数据。
 */

export interface ModelFamily {
  readonly id: string;
  readonly label: string;
  /** 家族识别正则；通用家族没有。 */
  readonly match?: RegExp;
}

export const MODEL_FAMILIES: readonly ModelFamily[] = [
  { id: 'deepseek', label: 'DeepSeek', match: /deepseek/i },
  { id: 'qwen', label: 'Qwen / 通义', match: /qwen|tongyi|dashscope/i },
  { id: 'glm', label: 'GLM / 智谱', match: /glm|chatglm|zhipu/i },
  { id: 'kimi', label: 'Kimi', match: /kimi|moonshot/i },
  { id: 'gpt', label: 'GPT / OpenAI', match: /gpt|openai|\bo[134]\b/i },
  { id: 'claude', label: 'Claude', match: /claude|anthropic/i },
  { id: 'gemini', label: 'Gemini', match: /gemini|google/i },
  { id: 'llama', label: 'Llama', match: /llama|\bmeta\b/i },
  { id: 'mistral', label: 'Mistral', match: /mistral|mixtral/i },
  { id: 'hunyuan', label: '混元', match: /hunyuan/i },
  { id: 'ernie', label: '文心', match: /ernie|wenxin/i },
  { id: 'doubao', label: '豆包 / Seed', match: /doubao|\bseed\b/i },
  { id: 'minimax', label: 'MiniMax', match: /minimax|abab/i },
  { id: 'step', label: '阶跃', match: /stepfun|step-/i },
];

/** 认不出模型名时的家族：通用，不猜。 */
export const GENERIC_FAMILY: ModelFamily = { id: 'generic', label: '通用模型' };

/** 模型名 → 家族；认不出时落到通用家族。 */
export function modelFamilyOf(model: string): ModelFamily {
  const name = String(model ?? '');
  return (
    MODEL_FAMILIES.find((family) => family.match !== undefined && family.match.test(name)) ??
    GENERIC_FAMILY
  );
}
