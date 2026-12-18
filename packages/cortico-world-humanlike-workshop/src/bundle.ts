/**
 * 单文件包格式的入口：实现在共享包 humanlike-playbook-schema 的 bundle.ts（#29 起）。
 *
 * 壳导入与工坊导出 / 导入用的是同一份 build / parse / verify：格式版本、packMeta、
 * 清单哈希与固定形状序列化只有一个实现，两边不会漂移。本文件只做转出，
 * 既有 `./bundle.ts` 的引用与测试不用改。
 */
export {
  BUNDLE_CANCELLED_MESSAGE,
  BUNDLE_ERROR_CODES,
  BUNDLE_FORMAT,
  BUNDLE_FORMAT_VERSION,
  BUNDLE_MANIFEST_ALGORITHM,
  MAX_BUNDLE_BYTES,
  MIN_BUNDLE_FORMAT_VERSION,
  WORKSHOP_PACKAGE_NAME,
  buildBundle,
  bundleContentOf,
  bundleDigest,
  bundleFailure,
  bundleFiles,
  bundleText,
  cancelledFailure,
  compareCodePoints,
  normalizeBundleFiles,
  parseBundle,
  sha256Hex,
  sortBundleFiles,
  undeclaredPackFiles,
  verifyBundle,
} from 'humanlike-playbook-schema';
export type {
  Bundle,
  BundleContent,
  BundleCreatedWith,
  BundleErrorCode,
  BundleFailure,
  BundleFile,
  BundleManifest,
  BundlePack,
  NormalizedBundleFiles,
} from 'humanlike-playbook-schema';
