/** webui/client.js 的最小类型声明，供包内测试 import 时不引入 DOM 类型。 */
export interface AuthorizationPanelClient {
  readonly panels: Record<string, { mount(ctx: unknown): void | Promise<void> }>;
}

declare const bundle: AuthorizationPanelClient;
export default bundle;
