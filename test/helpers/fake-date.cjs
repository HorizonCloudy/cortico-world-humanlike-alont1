// 把墙上时钟按天数偏移，用来在「未来」跑一遍现有测试。
// 偏移固定，所以相对时间（setTimeout、真实耗时）照常推进。
//
// **路径必须写绝对路径。** 测试会派生 cwd 不同的子进程，相对路径在那里解析不到。
//
// 本地跑法（仓库根，把 <repo> 换成仓库根的绝对路径）：
//   NODE_OPTIONS="--require <repo>/test/helpers/fake-date.cjs" FAKE_OFFSET_DAYS=190 pnpm test
// 包内跑法同上，命令换成 pnpm exec tsx --test test/*.test.ts。
//
// 偏移取 190 天，大于源码里最长的 180 天保留期。夹具写死日期而 harness 没钉时钟的
// 测试会在这一步红，不用等真实日历追上去。CI 每次跑这一步。
const RealDate = Date;
const days = Number(process.env.FAKE_OFFSET_DAYS ?? '0');
if (!Number.isFinite(days)) {
  throw new Error(`FAKE_OFFSET_DAYS 不是数字：${String(process.env.FAKE_OFFSET_DAYS)}`);
}
const delta = Math.round(days * 86400000);

// 用 Proxy 而不是 class：class 不能不带 new 调用，而原生 Date() 返回时间字符串。
// 只替换时钟，不改 Date 的其它行为。
const shiftedNow = () => RealDate.now() + delta;
const FakeDate = new Proxy(RealDate, {
  // Date() 不带 new：原生返回当前时间字符串，这里返回偏移后的时间字符串。
  apply() {
    return new RealDate(shiftedNow()).toString();
  },
  construct(target, args) {
    return args.length === 0 ? new target(shiftedNow()) : new target(...args);
  },
  get(target, prop, receiver) {
    if (prop === 'now') return shiftedNow;
    return Reflect.get(target, prop, receiver);
  },
});

globalThis.Date = FakeDate;
if (process.env.FAKE_DATE_DEBUG === '1') {
  console.error('[fake-date] now =', new RealDate(shiftedNow()).toISOString(), 'offsetDays =', days);
}