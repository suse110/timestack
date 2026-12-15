import { useCallback, useEffect, useState } from "react";
import { getAuthToken, setAuthToken, type AccountInfo } from "../account";
import { settingsKey } from "./settingsStore";

interface PairInfo {
  code: string;
  expiresAt: number;
  url: string;
  pairUrl: string;
}

interface Row extends AccountInfo {
  clients: number;
  peers: string[];
}

async function invokeCmd<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

/**
 * 设置页「家庭账号」：主人创建家人账号、生成手机配对码/链接、看在线状态、退出登录。
 * 家人账号的数据在各自独立的库里；程序使用记录只属于主人账号，不会出现在家人账号。
 */
export function FamilyAccounts({ toast, ownerCompanionUrl }: { toast: (m: string) => void; ownerCompanionUrl: string | null }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [pair, setPair] = useState<Record<string, PairInfo>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [tokenLoaded, setTokenLoaded] = useState(false);

  useEffect(() => {
    let dead = false;
    void getAuthToken().then((t) => {
      if (!dead) {
        setToken(t);
        setTokenLoaded(true);
      }
    });
    return () => {
      dead = true;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!token) return;
    try {
      const list = await invokeCmd<AccountInfo[]>("auth_list_accounts", { token });
      const withClients = await Promise.all(
        list.map(async (a) => {
          const info = await invokeCmd<{ count: number; peers: string[] }>("companion_clients", { accountId: a.id })
            .catch(() => ({ count: 0, peers: [] }));
          return { ...a, clients: info.count, peers: info.peers };
        }),
      );
      setRows(withClients);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [token]);

  useEffect(() => {
    void refresh();
    const id = window.setInterval(() => void refresh(), 3000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const ownerPort = (() => {
    if (!ownerCompanionUrl) return 0;
    try {
      return Number(new URL(ownerCompanionUrl).port) || 0;
    } catch {
      return 0;
    }
  })();

  const makePair = async (account: Row) => {
    if (!token) return;
    if (account.isOwner && !ownerPort) {
      setError("请先在上方开启「手机外屏」，再生成主人账号的配对码");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const info = await invokeCmd<PairInfo>("account_pair_code", {
        token,
        accountId: account.id,
        port: account.isOwner ? ownerPort : undefined,
      });
      setPair((prev) => ({ ...prev, [account.id]: info }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    if (!token) return;
    if (!username.trim()) {
      setError("请输入家人账号的用户名");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await invokeCmd<AccountInfo>("account_create", {
        token,
        username: username.trim(),
        displayName: displayName.trim() || username.trim(),
      });
      setUsername("");
      setDisplayName("");
      setCreating(false);
      await refresh();
      toast("家人账号已创建，生成配对码后即可在手机上使用");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (account: Row) => {
    if (!token || account.isOwner) return;
    if (
      !window.confirm(
        `删除「${account.displayName}」？\n\n该账号的计时、计划、备注和手机配对会被一起清除，无法恢复。`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await invokeCmd("account_delete", { token, accountId: account.id });
      try {
        localStorage.removeItem(settingsKey(account.id));
      } catch {
        /* localStorage 不可用时忽略 */
      }
      setPair((prev) => {
        const next = { ...prev };
        delete next[account.id];
        return next;
      });
      await refresh();
      toast("账号已删除");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (text: string, ok: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(ok);
    } catch {
      toast(text);
    }
  };

  const logout = async () => {
    if (!token) return;
    if (!window.confirm("退出后需要重新登录主人账号，家人手机配对不受影响。确定退出？")) return;
    try {
      await invokeCmd("auth_logout", { token });
    } catch {
      /* 即使后端失败也清掉本地 token */
    }
    await setAuthToken(null);
    location.reload();
  };

  if (!tokenLoaded) {
    return (
      <div className="field">
        家庭账号
        <span className="muted">正在读取…</span>
      </div>
    );
  }

  if (!token) {
    return (
      <div className="field">
        家庭账号
        <span className="muted">当前没有登录凭证，请重新登录主人账号。</span>
      </div>
    );
  }

  return (
    <div className="field acct-panel">
      <div className="acct-head">
        <span>家庭账号</span>
        <button className="mini" onClick={() => setCreating((v) => !v)}>
          {creating ? "取消" : "＋ 添加家人"}
        </button>
      </div>
      <span className="muted" style={{ lineHeight: 1.7 }}>
        每个账号的数据完全独立；电脑上的程序使用记录只属于主人账号。家人用手机输入一次性配对码，配对一次后长期免登录。
      </span>

      {creating && (
        <div className="acct-create">
          <input
            className="input"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="用户名（英文/数字，用于区分账号）"
            maxLength={32}
          />
          <input
            className="input"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder="显示名称（可选，例如：老婆）"
            maxLength={32}
          />
          <button className="mini primary" onClick={create} disabled={busy}>
            创建账号
          </button>
        </div>
      )}

      <div className="acct-list">
        {rows.map((a) => {
          const info = pair[a.id];
          const expired = info ? info.expiresAt < Date.now() : false;
          return (
            <div className="acct-row" key={a.id}>
              <div className="acct-id">
                <b>{a.displayName}</b>
                <span className="muted">
                  @{a.username}
                  {a.isOwner ? " · 主人" : ""}
                  {a.isOwner ? "" : ` · 端口 ${a.companionPort}`}
                </span>
              </div>
              <div className="acct-state">
                <i className={a.clients > 0 ? "on" : ""} />
                {a.clients > 0 ? `${a.clients} 台手机在线${a.peers.length ? `（${a.peers.join("、")}）` : ""}` : "手机未连接"}
              </div>
              <div className="acct-actions">
                <button className="mini" onClick={() => void makePair(a)} disabled={busy}>
                  生成配对码
                </button>
                {!a.isOwner && (
                  <button className="mini danger" onClick={() => void remove(a)} disabled={busy}>
                    删除账号
                  </button>
                )}
              </div>
              {info && (
                <div className="acct-pair">
                  <div className="acct-code">{info.code}</div>
                  <div className="acct-pair-side">
                    <span className="muted">{expired ? "已过期，请重新生成" : "10 分钟内有效，且只能使用一次"}</span>
                    <span className="muted acct-url">{info.url}</span>
                    <div className="acct-actions">
                      <button className="mini" onClick={() => void copyText(info.pairUrl, "配对链接已复制，用手机浏览器打开即可")}>
                        复制配对链接
                      </button>
                      <button className="mini" onClick={() => void copyText(info.url, "手机地址已复制，让手机收藏它即可长期使用")}>
                        复制手机地址
                      </button>
                    </div>
                    <span className="muted">配对一次后，让手机收藏上面的「手机地址」（或添加到主屏幕），以后直接打开，无需再配对。</span>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {error && <div className="auth-error">{error}</div>}

      <button className="mini danger acct-logout" onClick={() => void logout()}>
        退出主人账号
      </button>
    </div>
  );
}
