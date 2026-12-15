import { useEffect, useState, type FormEvent } from "react";
import { App } from "./App";
import { getAuthToken, isTauri, setAuthToken, type AccountInfo } from "../account";

type Stage = "checking" | "setup" | "login";

/**
 * 桌面登录门：首次创建主人账号，之后用本地长期 token 自动登录。
 * 家人账号不从这里登录（她们用手机配对码）；手机服务本身按 token 鉴权。
 */
export function AuthGate() {
  const [stage, setStage] = useState<Stage>("checking");
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [demo, setDemo] = useState(false);

  useEffect(() => {
    if (!isTauri()) {
      setStage("login");
      return;
    }
    let dead = false;
    void (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const needsSetup = await invoke<boolean>("auth_needs_setup");
        if (dead) return;
        if (needsSetup) {
          setStage("setup");
          return;
        }
        const token = await getAuthToken();
        if (dead) return;
        if (token) {
          const me = await invoke<AccountInfo | null>("auth_me", { token });
          if (dead) return;
          if (me?.isOwner) {
            setAccount(me);
            return;
          }
          await setAuthToken(null);
          if (dead) return;
        }
        setStage("login");
      } catch (e) {
        if (!dead) {
          setError(e instanceof Error ? e.message : String(e));
          setStage("login");
        }
      }
    })();
    return () => {
      dead = true;
    };
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    const name = username.trim();
    if (!name) {
      setError("请输入用户名");
      return;
    }
    if (password.length < 6) {
      setError("密码至少 6 位");
      return;
    }
    if (stage === "setup" && password !== confirm) {
      setError("两次输入的密码不一致");
      return;
    }
    setBusy(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const result =
        stage === "setup"
          ? await invoke<{ token: string; account: AccountInfo }>("auth_setup_owner", {
              username: name,
              password,
              displayName: displayName.trim() || name,
            })
          : await invoke<{ token: string; account: AccountInfo }>("auth_login", { username: name, password });
      if (!result.account.isOwner) {
        // 家人账号不能在电脑端登录；顺手把刚建的会话作废
        void import("@tauri-apps/api/core")
          .then(({ invoke }) => invoke("auth_logout", { token: result.token }))
          .catch(() => {});
        setError("家人账号请用手机配对使用，不能在电脑端登录");
        setBusy(false);
        return;
      }
      await setAuthToken(result.token);
      setAccount(result.account);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  if (demo) return <App key="demo" accountId="demo" demo onExitDemo={() => setDemo(false)} />;
  if (account) return <App key={account.id} accountId={account.id} onStartDemo={() => setDemo(true)} />;

  return (
    <div className="auth-screen">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-brand">TimeStack</div>
        <div className="auth-sub">
          {stage === "setup" ? "第一次使用：创建主人账号。之后长期免登录。" : "登录你的时间账本"}
        </div>
        {stage === "checking" ? (
          <div className="auth-hint">正在检查登录…</div>
        ) : (
          <>
            <label className="auth-field">
              用户名
              <input
                autoFocus
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                maxLength={32}
                placeholder="例如：我"
              />
            </label>
            {stage === "setup" && (
              <label className="auth-field">
                显示名称（可选）
                <input
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  maxLength={32}
                  placeholder="例如：主人"
                />
              </label>
            )}
            <label className="auth-field">
              密码
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={stage === "setup" ? "new-password" : "current-password"}
                maxLength={128}
                placeholder="至少 6 位"
              />
            </label>
            {stage === "setup" && (
              <label className="auth-field">
                确认密码
                <input
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  autoComplete="new-password"
                  maxLength={128}
                />
              </label>
            )}
            {error && <div className="auth-error">{error}</div>}
            <button className="auth-submit" type="submit" disabled={busy}>
              {busy ? "请稍候…" : stage === "setup" ? "创建并进入" : "登录"}
            </button>
            <div className="auth-hint">
              主人账号管理电脑上的全部数据。家人账号在设置里创建，用手机输入一次性配对码即可长期使用。
            </div>
            <button type="button" className="mini auth-demo" onClick={() => setDemo(true)}>
              先看看演示（不会动真实数据）
            </button>
          </>
        )}
      </form>
    </div>
  );
}
