/** 校验失败的统一文本：world 的 validate 与 preview 两条路径共用。 */
import type { ValidationIssue } from 'humanlike-playbook-schema';

/** 一条错误：code、位置（包级 / 文件 / 字段）与人能看懂的原因。 */
export function issueLine(issue: ValidationIssue): string {
  const where =
    issue.file === undefined
      ? '（包级）'
      : issue.field === undefined
        ? issue.file
        : `${issue.file} · ${issue.field}`;
  return `- [${issue.code}] ${where}：${issue.message}${issue.remedy ?? ''}`;
}

/** 失败文本只在这里拼：条数 + 逐条 code/file/field/原因。 */
export function failureText(issues: readonly ValidationIssue[]): string {
  return `校验失败：${issues.length} 处\n${issues.map(issueLine).join('\n')}`;
}
