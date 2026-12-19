/**
 * 登录模块的公开入口：World、配置与测试只从这里取，不深引内部文件。
 */
export {
  HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS,
  LOGIN_PROVIDERS,
  LoginManager,
  loginProviderLabel,
  normalizeLoginConfig,
  normalizeProvider,
  type HumanlikeWorkshopLoginSection,
  type LoginManagerOptions,
  type LoginProvider,
  type LoginRuntimeOptions,
  type LoginSnapshot,
  type NormalizedLoginConfig,
} from './manager.ts';
export { FFA_CLIENT_SECRET_NAME, FFA_DISCOVERY_URL, FFA_ISSUER } from './ffa.ts';
export {
  GITHUB_DEVICE_CODE_URL,
  GITHUB_TOKEN_URL,
  GITHUB_USER_URL,
  GITHUB_VERIFICATION_URL,
  type GithubPending,
  type GithubPoll,
} from './github.ts';
export {
  loginFailure,
  oauthErrorText,
  type LoginFailure,
  type LoginFetch,
  type LoginResult,
} from '../login-net.ts';
