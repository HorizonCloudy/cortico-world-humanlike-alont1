/** 工坊的「预审实现目录」：直接复用共享包的内置实现表，不手抄。 */
import { BUILTIN_IMPLEMENTATIONS } from 'humanlike-playbook-schema';
import type { ImplementationInfo } from 'humanlike-playbook-schema';

export const WORKSHOP_IMPLEMENTATIONS: ReadonlyMap<string, ImplementationInfo> =
  BUILTIN_IMPLEMENTATIONS;
