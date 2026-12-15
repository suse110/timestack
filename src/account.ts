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

/**
 * 桌面端登录 token 存在数据根里的 auth.db（随数据目录迁移，WebView2 缓存重建也不丢）；
 * 只有浏览器预览 / 冒烟测试没有后端时才退回 localStorage。
 */
export async function getAuthToken(): Promise<string | null> {
  if (isTauri()) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      return (await invoke<string | null>("desktop_token_get")) ?? null;
    } catch {
      return null;
    }
  }
  try {
    return localStorage.getItem(AUTH_TOKEN_KEY);
  } catch {
    return null;
  }
}

export async function setAuthToken(token: string | null): Promise<void> {
  if (isTauri()) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("desktop_token_set", { token: token || null });
      return;
    } catch {
      /* 后端不可用时忽略 */
    }
  }
  try {
    if (token) localStorage.setItem(AUTH_TOKEN_KEY, token);
    else localStorage.removeItem(AUTH_TOKEN_KEY);
  } catch {
    /* localStorage 不可用时忽略 */
  }
}

const ONBOARDED_KEY = "timestack.onboarded.v1";

/** 任务面板首次引导标记：桌面端存 auth.db，随数据目录迁移；浏览器退回 localStorage */
export async function getOnboarded(): Promise<boolean> {
  if (isTauri()) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      return await invoke<boolean>("desktop_onboarded_get");
    } catch {
      return true;
    }
  }
  try {
    return localStorage.getItem(ONBOARDED_KEY) === "1";
  } catch {
    return true;
  }
}

export async function setOnboarded(): Promise<void> {
  if (isTauri()) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("desktop_onboarded_set");
      return;
    } catch {
      /* 后端不可用时忽略 */
    }
  }
  try {
    localStorage.setItem(ONBOARDED_KEY, "1");
  } catch {
    /* localStorage 不可用时忽略 */
  }
}
