/**
 * 登录模块的公开入口：World、配置与测试只从这里取，不深引内部文件。
 */
export {
  HUMANLIKE_WORKSHOP_LOGIN_DEFAULTS,
  LOGIN_PROVIDERS,
  LoginManager,
  type HumanlikeWorkshopLoginSection,
  type LoginRuntimeOptions,
} from './manager.ts';
export { FFA_DISCOVERY_URL, FFA_ISSUER } from './ffa.ts';
export {
  GITHUB_DEVICE_CODE_URL,
  GITHUB_TOKEN_URL,
  GITHUB_USER_URL,
} from './github.ts';
export { loginFailure, type LoginFetch } from '../login-net.ts';
