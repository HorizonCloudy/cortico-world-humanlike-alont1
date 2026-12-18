/** 跨模块共用的错误文案与折叠：一处定义，导出 / 导入 / 草稿读取都从这里取。 */
import { BUNDLE_CANCELLED_MESSAGE } from 'humanlike-playbook-schema';

/** 宿主放弃调用时的统一文案；带码的失败再各自套上 E_DRAFT_* / E_BUNDLE_*。 */
export const CANCELLED_MESSAGE = BUNDLE_CANCELLED_MESSAGE;

/** 把任意抛出值折成一行人话。 */
export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
