import { runOffset } from './gate.mjs'

// 查日历炸弹时先跑本脚本，不要先派 workflow。
// 190 天大于源码最长的 180 天保留期，fake-date.cjs 会在四包测试里钉住时钟。
process.exitCode = await runOffset(190)
