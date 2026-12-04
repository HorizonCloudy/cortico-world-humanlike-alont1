// 本仓未装 @types/jsdom；测试只用到 JSDOM 的基本构造与 window/document，这里给最小声明。
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string, options?: { url?: string })
    readonly window: Window & typeof globalThis & { confirm?: (message?: string) => boolean }
  }
}
