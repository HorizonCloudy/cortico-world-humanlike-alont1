/** webui/client.js 的最小类型声明，供包内测试 import 时不引入 DOM 类型。 */

/** UI 沙箱助手：与共享 schema 的 sandbox.ts 同一语义。 */
export interface SandboxHelpers {
  readonly iframeSandbox: string;
  readonly forbiddenTokens: readonly string[];
  readonly messageType: string;
  readonly messageIdPattern: RegExp;
  readonly actionPattern: RegExp;
  readonly forbiddenActions: readonly string[];
  readonly maxMessageBytes: number;
  csp(nonce?: string): string;
  document(options?: {
    html?: string;
    svg?: string;
    script?: string;
    scripts?: readonly string[];
    style?: string;
    nonce?: string;
    title?: string;
  }): string;
  isMessage(data: unknown): boolean;
  acceptMessage(
    data: unknown,
    check?: { sourceMatches?: boolean; expectedId?: string },
  ): { ok: boolean; reason?: string; message?: unknown };
  isReadyPayload(payload: unknown): boolean;
  isActionPayload(payload: unknown): boolean;
  isReplyPayload(payload: unknown): boolean;
  isForbiddenAction(action: string): boolean;
  acceptAction(
    data: unknown,
    check?: { sourceMatches?: boolean; allowedActions?: readonly string[] },
  ): { ok: boolean; reason?: string; message?: unknown };
  nonce(randomBytes?: (length: number) => Uint8Array): string;
  bridgeScript(): string;
  createFrame(
    ui: { h(tag: string): unknown },
    options?: {
      html?: string;
      svg?: string;
      script?: string;
      scripts?: readonly string[];
      style?: string;
      nonce?: string;
      title?: string;
      expectedId?: string;
    },
  ): {
    frame: unknown;
    handle(event: { source: unknown; data: unknown }): {
      ok: boolean;
      reason?: string;
      message?: unknown;
    };
    onMessage(fn: (message: unknown) => void): void;
    post(message: { id: string; payload?: unknown }): void;
    dispose(): void;
  };
  createActionFrame(
    ui: { h(tag: string): unknown },
    options?: {
      html?: string;
      svg?: string;
      scripts?: readonly string[];
      nonce?: string;
      title?: string;
      allowedActions?: readonly string[];
      onAction?(request: { action: string; args: readonly unknown[] }): unknown;
      onReady?(): void;
    },
  ): {
    frame: unknown;
    handle(event: { source: unknown; data: unknown }): {
      ok: boolean;
      reason?: string;
      message?: unknown;
    };
    onMessage(fn: (message: unknown) => void): void;
    post(message: { id: string; payload?: unknown }): void;
    dispose(): void;
  };
}

export interface AuthorizationPanelClient {
  readonly panels: Record<string, { mount(ctx: unknown): void | Promise<void> }>;
  readonly sandbox: SandboxHelpers;
}

declare const bundle: AuthorizationPanelClient;
export default bundle;
