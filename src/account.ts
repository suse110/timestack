/** 窗口 ↔ 账号：主人用 main/mini，家人账号用隐藏窗口 acct-<id>。 */

export const OWNER_ID = "owner";
export const AUTH_TOKEN_KEY = "timestack.auth.token";

export interface AccountInfo {
  id: string;
  username: string;
  displayName: string;
  isOwner: boolean;
  companionPort: number;
  createdAt: number;
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function currentWindowLabel(): string {
  if (!isTauri()) return "main";
  try {
    // 动态 import 不适合同步读取 label；这里用 Tauri 注入的全局元数据。
    const internals = (window as unknown as { __TAURI_INTERNALS__?: { metadata?: { currentWebview?: { label?: string } } } })
      .__TAURI_INTERNALS__;
    return internals?.metadata?.currentWebview?.label ?? "main";
  } catch {
    return "main";
  }
}

export function isHostWindow(): boolean {
  return currentWindowLabel().startsWith("acct-");
}

export function accountIdForWindow(): string {
  const label = currentWindowLabel();
  return label.startsWith("acct-") ? label.slice("acct-".length) : OWNER_ID;
}

export function getAuthToken(): string | null {
  try {
    return localStorage.getItem(AUTH_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setAuthToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(AUTH_TOKEN_KEY, token);
    else localStorage.removeItem(AUTH_TOKEN_KEY);
  } catch {
    /* localStorage 不可用时忽略 */
  }
}
