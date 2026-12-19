/**
 * 单文件包格式的入口：实现在共享包 humanlike-playbook-schema 的 bundle.ts（#29 起）。
 *
 * 壳导入与工坊导出 / 导入用的是同一份 build / parse / verify：格式版本、packMeta、
 * 清单哈希与固定形状序列化只有一个实现，两边不会漂移。本文件只转出工坊实际用到的名字，
 * 其余从共享包直接取。
 */
export {
  BUNDLE_ERROR_CODES,
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_VERSION,
  MAX_BUNDLE_BYTES,
  buildBundle,
  bundleDigest,
  bundleFailure,
  bundleFiles,
  bundleText,
  cancelledFailure,
  compareCodePoints,
  normalizeBundleFiles,
  parseBundle,
  sortBundleFiles,
  undeclaredPackFiles,
  verifyBundle,
} from 'humanlike-playbook-schema';
export type {
  Bundle,
  BundleContent,
  BundleFailure,
  BundleFile,
} from 'humanlike-playbook-schema';
