//! 家庭多账号：账号、长期会话 token、手机一次性配对码。
//!
//! 密码只在本机 `auth.db` 里以加盐迭代 SHA-256 保存；手机端不传密码，
//! 用桌面生成的一次性配对码换长期 token。桌面 IPC 本身是可信的，
//! 登录门只用于桌面 UI；手机 HTTP/WS 必须带 token。

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Mutex;

const HASH_ROUNDS: u32 = 20_000;
const PAIR_TTL_MS: i64 = 10 * 60 * 1000;

#[derive(Clone, Debug, Serialize)]
pub struct Account {
    pub id: String,
    pub username: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
    #[serde(rename = "isOwner")]
    pub is_owner: bool,
    #[serde(rename = "companionPort")]
    pub companion_port: u16,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
}

#[derive(Serialize)]
pub struct AuthResult {
    pub token: String,
    pub account: Account,
}

pub struct Auth {
    conn: Mutex<Connection>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    let _ = getrandom::fill(&mut buf);
    buf
}

fn random_hex(n: usize) -> String {
    hex::encode(random_bytes(n))
}

fn hash_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn hash_password(password: &str, salt: &[u8]) -> String {
    let mut digest = {
        let mut h = Sha256::new();
        h.update(salt);
        h.update(password.as_bytes());
        h.finalize()
    };
    for _ in 0..HASH_ROUNDS {
        let mut h = Sha256::new();
        h.update(salt);
        h.update(digest);
        digest = h.finalize();
    }
    format!("sha256${}${}", hex::encode(salt), hex::encode(digest))
}

fn verify_password(password: &str, stored: &str) -> bool {
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 3 || parts[0] != "sha256" {
        return false;
    }
    let Ok(salt) = hex::decode(parts[1]) else {
        return false;
    };
    let Ok(expected) = hex::decode(parts[2]) else {
        return false;
    };
    let got = hash_password(password, &salt);
    let got_hash = got.rsplit('$').next().unwrap_or("");
    let Ok(got) = hex::decode(got_hash) else {
        return false;
    };
    ct_eq(&got, &expected)
}

fn validate_username(username: &str) -> Result<(), String> {
    let u = username.trim();
    if u.is_empty() || u.len() > 32 {
        return Err("用户名需要 1–32 个字符".into());
    }
    Ok(())
}

fn validate_credentials(username: &str, password: &str) -> Result<(), String> {
    validate_username(username)?;
    if password.len() < 6 {
        return Err("密码至少 6 位".into());
    }
    if password.len() > 128 {
        return Err("密码太长".into());
    }
    Ok(())
}

impl Auth {
    pub fn open(dir: &Path) -> Result<Self, String> {
        let conn = Connection::open(dir.join("auth.db")).map_err(|e| e.to_string())?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             CREATE TABLE IF NOT EXISTS accounts(
                 id TEXT PRIMARY KEY,
                 username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                 display_name TEXT NOT NULL,
                 password_hash TEXT NOT NULL,
                 is_owner INTEGER NOT NULL DEFAULT 0,
                 companion_port INTEGER NOT NULL DEFAULT 0,
                 created_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS sessions(
                 token_hash TEXT PRIMARY KEY,
                 account_id TEXT NOT NULL,
                 created_at INTEGER NOT NULL,
                 last_seen INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id);
             CREATE TABLE IF NOT EXISTS pair_codes(
                 code TEXT PRIMARY KEY,
                 account_id TEXT NOT NULL,
                 expires_at INTEGER NOT NULL,
                 used INTEGER NOT NULL DEFAULT 0
             );
             -- 桌面端自己的少量持久状态（自动登录 token、引导标记等）。
             -- 放进数据根里的库，随数据目录一起迁移，不依赖 WebView2 的 localStorage。
             CREATE TABLE IF NOT EXISTS desktop_state(
                 key TEXT PRIMARY KEY,
                 value TEXT NOT NULL
             );",
        )
        .map_err(|e| e.to_string())?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn desktop_state_get(&self, key: &str) -> Result<Option<String>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT value FROM desktop_state WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    pub fn desktop_state_set(&self, key: &str, value: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        match value {
            Some(v) => conn
                .execute(
                    "INSERT INTO desktop_state (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![key, v],
                )
                .map_err(|e| e.to_string())?,
            None => conn
                .execute("DELETE FROM desktop_state WHERE key = ?1", params![key])
                .map_err(|e| e.to_string())?,
        };
        Ok(())
    }

    pub fn owner_exists(&self) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let n: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM accounts WHERE is_owner = 1",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(n > 0)
    }

    /// WAL 落盘：迁移数据目录前调用，保证复制出去的 auth.db 是最新的
    pub fn checkpoint(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn setup_owner(
        &self,
        username: &str,
        password: &str,
        display_name: &str,
    ) -> Result<AuthResult, String> {
        validate_credentials(username, password)?;
        if self.owner_exists()? {
            return Err("主人账号已存在，请直接登录".into());
        }
        let display = display_name.trim();
        let display = if display.is_empty() { username.trim() } else { display };
        {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO accounts (id, username, display_name, password_hash, is_owner, companion_port, created_at)
                 VALUES ('owner', ?1, ?2, ?3, 1, 0, ?4)",
                params![
                    username.trim(),
                    display,
                    hash_password(password, &random_bytes(16)),
                    now_ms()
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        let account = self
            .account("owner")?
            .ok_or_else(|| "创建主人账号失败".to_string())?;
        let token = self.create_session("owner")?;
        Ok(AuthResult { token, account })
    }

    pub fn login(&self, username: &str, password: &str) -> Result<AuthResult, String> {
        let row = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            conn.query_row(
                "SELECT id, password_hash FROM accounts WHERE username = ?1 COLLATE NOCASE",
                params![username.trim()],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?
        };
        let (id, hash) = row.ok_or_else(|| "用户名或密码不正确".to_string())?;
        if !verify_password(password, &hash) {
            return Err("用户名或密码不正确".into());
        }
        let account = self
            .account(&id)?
            .ok_or_else(|| "账号不存在".to_string())?;
        let token = self.create_session(&id)?;
        Ok(AuthResult { token, account })
    }

    fn create_session(&self, account_id: &str) -> Result<String, String> {
        let token = random_hex(32);
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let now = now_ms();
        conn.execute(
            "INSERT INTO sessions (token_hash, account_id, created_at, last_seen)
             VALUES (?1, ?2, ?3, ?3)",
            params![hash_token(&token), account_id, now],
        )
        .map_err(|e| e.to_string())?;
        Ok(token)
    }

    pub fn session_account(&self, token: &str) -> Result<Option<Account>, String> {
        if token.is_empty() {
            return Ok(None);
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let account_id: Option<String> = conn
            .query_row(
                "SELECT account_id FROM sessions WHERE token_hash = ?1",
                params![hash_token(token)],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(id) = account_id else {
            return Ok(None);
        };
        let _ = conn.execute(
            "UPDATE sessions SET last_seen = ?1 WHERE token_hash = ?2",
            params![now_ms(), hash_token(token)],
        );
        let account = conn
            .query_row(
                "SELECT id, username, display_name, is_owner, companion_port, created_at
                 FROM accounts WHERE id = ?1",
                params![id],
                |r| {
                    Ok(Account {
                        id: r.get(0)?,
                        username: r.get(1)?,
                        display_name: r.get(2)?,
                        is_owner: r.get::<_, i64>(3)? != 0,
                        companion_port: r.get::<_, i64>(4)? as u16,
                        created_at: r.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(|e| e.to_string())?;
        Ok(account)
    }

    pub fn token_for_account(&self, token: &str, account_id: &str) -> Result<bool, String> {
        let Some(account) = self.session_account(token)? else {
            return Ok(false);
        };
        Ok(account.id == account_id)
    }

    pub fn logout(&self, token: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM sessions WHERE token_hash = ?1",
            params![hash_token(token)],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn account(&self, account_id: &str) -> Result<Option<Account>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT id, username, display_name, is_owner, companion_port, created_at
             FROM accounts WHERE id = ?1",
            params![account_id],
            |r| {
                Ok(Account {
                    id: r.get(0)?,
                    username: r.get(1)?,
                    display_name: r.get(2)?,
                    is_owner: r.get::<_, i64>(3)? != 0,
                    companion_port: r.get::<_, i64>(4)? as u16,
                    created_at: r.get(5)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    /// 家人账号实际监听端口（端口被占时会顺延，配对链接要跟着实际端口走）
    pub fn set_companion_port(&self, account_id: &str, port: u16) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE accounts SET companion_port = ?1 WHERE id = ?2 AND is_owner = 0",
            params![port as i64, account_id],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn list_accounts(&self) -> Result<Vec<Account>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, username, display_name, is_owner, companion_port, created_at
                 FROM accounts ORDER BY is_owner DESC, created_at ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(Account {
                    id: r.get(0)?,
                    username: r.get(1)?,
                    display_name: r.get(2)?,
                    is_owner: r.get::<_, i64>(3)? != 0,
                    companion_port: r.get::<_, i64>(4)? as u16,
                    created_at: r.get(5)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    /// 家人账号没有密码入口（手机用配对码换 token）；这里仍写入随机哈希满足 NOT NULL，
    /// 即使有人调用 auth_login 也永远无法通过密码校验。
    pub fn create_account(&self, username: &str, display_name: &str) -> Result<Account, String> {
        validate_username(username)?;
        let display = display_name.trim();
        let display = if display.is_empty() { username.trim() } else { display };
        let id = format!("u-{}", random_hex(6));
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let next_port: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(companion_port), 8789) FROM accounts WHERE is_owner = 0",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        let port = next_port.max(8789) + 1;
        conn.execute(
            "INSERT INTO accounts (id, username, display_name, password_hash, is_owner, companion_port, created_at)
             VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6)",
            params![
                id,
                username.trim(),
                display,
                hash_password(&random_hex(16), &random_bytes(16)),
                port,
                now_ms()
            ],
        )
        .map_err(|e| {
            if e.to_string().contains("UNIQUE") {
                "用户名已被使用".to_string()
            } else {
                e.to_string()
            }
        })?;
        drop(conn);
        self.account(&id)?
            .ok_or_else(|| "创建账号失败".to_string())
    }

    /// 删除家人账号：账号行、会话、配对码一起清掉；数据文件由 DbRegistry 负责。
    pub fn delete_account(&self, account_id: &str) -> Result<(), String> {
        if account_id == "owner" {
            return Err("不能删除主人账号".into());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let owner: Option<i64> = conn
            .query_row(
                "SELECT is_owner FROM accounts WHERE id = ?1",
                params![account_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        match owner {
            None => return Err("账号不存在".into()),
            Some(1) => return Err("不能删除主人账号".into()),
            _ => {}
        }
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM sessions WHERE account_id = ?1", params![account_id])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM pair_codes WHERE account_id = ?1", params![account_id])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM accounts WHERE id = ?1", params![account_id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// 生成 6 位一次性配对码（10 分钟有效）；同一账号旧码作废。
    pub fn create_pair_code(&self, account_id: &str) -> Result<(String, i64), String> {
        if self.account(account_id)?.is_none() {
            return Err("账号不存在".into());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM pair_codes WHERE account_id = ?1",
            params![account_id],
        )
        .map_err(|e| e.to_string())?;
        let expires = now_ms() + PAIR_TTL_MS;
        let mut code = String::new();
        for _ in 0..8 {
            let n = (u32::from_le_bytes(random_bytes(4).try_into().unwrap_or([0; 4])) % 1_000_000) as u32;
            let candidate = format!("{n:06}");
            if tx
                .execute(
                    "INSERT INTO pair_codes (code, account_id, expires_at, used)
                     VALUES (?1, ?2, ?3, 0)",
                    params![candidate, account_id, expires],
                )
                .is_ok()
            {
                code = candidate;
                break;
            }
        }
        if code.is_empty() {
            return Err("生成配对码失败，请重试".into());
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok((code, expires))
    }

    /// 预览配对码对应的账号（不消费配对码），手机端确认页用。
    pub fn pair_code_account(&self, code: &str, account_id: &str) -> Result<Account, String> {
        let code = code.trim();
        if code.len() != 6 || !code.chars().all(|c| c.is_ascii_digit()) {
            return Err("配对码应为 6 位数字".into());
        }
        let row: Option<(i64, i64)> = {
            let conn = self.conn.lock().map_err(|e| e.to_string())?;
            conn.query_row(
                "SELECT expires_at, used FROM pair_codes WHERE code = ?1 AND account_id = ?2",
                params![code, account_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?
        };
        let Some((expires_at, used)) = row else {
            return Err("配对码无效，请在桌面端重新生成".into());
        };
        if used != 0 {
            return Err("配对码已使用，请在桌面端重新生成".into());
        }
        if expires_at < now_ms() {
            return Err("配对码已过期，请在桌面端重新生成".into());
        }
        self.account(account_id)?
            .ok_or_else(|| "账号不存在".to_string())
    }

    /// 手机用配对码换长期 token；码只能用一次，且只能在对应账号的端口上兑换。
    pub fn redeem_pair_code_for(&self, code: &str, account_id: &str) -> Result<AuthResult, String> {
        let code = code.trim();
        if code.len() != 6 || !code.chars().all(|c| c.is_ascii_digit()) {
            return Err("配对码应为 6 位数字".into());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let row: Option<(String, i64, i64)> = tx
            .query_row(
                "SELECT account_id, expires_at, used FROM pair_codes WHERE code = ?1 AND account_id = ?2",
                params![code, account_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((account_id, expires_at, used)) = row else {
            return Err("配对码无效，请在桌面端重新生成".into());
        };
        if used != 0 {
            return Err("配对码已使用，请在桌面端重新生成".into());
        }
        if expires_at < now_ms() {
            return Err("配对码已过期，请在桌面端重新生成".into());
        }
        tx.execute(
            "UPDATE pair_codes SET used = 1 WHERE code = ?1",
            params![code],
        )
        .map_err(|e| e.to_string())?;
        let token = random_hex(32);
        let now = now_ms();
        tx.execute(
            "INSERT INTO sessions (token_hash, account_id, created_at, last_seen)
             VALUES (?1, ?2, ?3, ?3)",
            params![hash_token(&token), account_id, now],
        )
        .map_err(|e| e.to_string())?;
        let account = tx
            .query_row(
                "SELECT id, username, display_name, is_owner, companion_port, created_at
                 FROM accounts WHERE id = ?1",
                params![account_id],
                |r| {
                    Ok(Account {
                        id: r.get(0)?,
                        username: r.get(1)?,
                        display_name: r.get(2)?,
                        is_owner: r.get::<_, i64>(3)? != 0,
                        companion_port: r.get::<_, i64>(4)? as u16,
                        created_at: r.get(5)?,
                    })
                },
            )
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(AuthResult { token, account })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_roundtrip() {
        let salt = random_bytes(16);
        let stored = hash_password("secret123", &salt);
        assert!(verify_password("secret123", &stored));
        assert!(!verify_password("secret124", &stored));
    }

    #[test]
    fn owner_pair_and_login() {
        let dir = std::env::temp_dir().join(format!("timestack-auth-{}", random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        let auth = Auth::open(&dir).unwrap();
        assert!(!auth.owner_exists().unwrap());
        let owner = auth.setup_owner("me", "secret123", "我").unwrap();
        assert!(owner.account.is_owner);
        let login = auth.login("me", "secret123").unwrap();
        assert_eq!(login.account.id, "owner");
        let family = auth.create_account("wife", "老婆").unwrap();
        assert!(!family.is_owner);
        assert!(family.companion_port >= 8790);
        let (code, _) = auth.create_pair_code(&family.id).unwrap();
        // 在别的账号端口上兑换会被拒绝，且不消耗码
        assert!(auth.redeem_pair_code_for(&code, "owner").is_err());
        let paired = auth.redeem_pair_code_for(&code, &family.id).unwrap();
        assert_eq!(paired.account.id, family.id);
        assert!(auth.redeem_pair_code_for(&code, &family.id).is_err());
        assert!(auth
            .session_account(&paired.token)
            .unwrap()
            .is_some_and(|a| a.id == family.id));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pair_code_preview_does_not_consume() {
        let dir = std::env::temp_dir().join(format!("timestack-auth-{}", random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        let auth = Auth::open(&dir).unwrap();
        auth.setup_owner("me", "secret123", "我").unwrap();
        let family = auth.create_account("wife", "老婆").unwrap();
        let (code, _) = auth.create_pair_code(&family.id).unwrap();

        // 预览能看到账号，但不会把码用掉
        assert_eq!(auth.pair_code_account(&code, &family.id).unwrap().id, family.id);
        // 不能跨账号预览
        assert!(auth.pair_code_account(&code, "owner").is_err());
        // 预览后仍然可以正常兑换
        assert_eq!(
            auth.redeem_pair_code_for(&code, &family.id).unwrap().account.id,
            family.id
        );
        // 用过之后预览也会失败
        assert!(auth.pair_code_account(&code, &family.id).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn desktop_state_roundtrip_survives_reopen() {
        let dir = std::env::temp_dir().join(format!("timestack-auth-state-{}", random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        {
            let auth = Auth::open(&dir).unwrap();
            assert_eq!(auth.desktop_state_get("authToken").unwrap(), None);
            auth.desktop_state_set("authToken", Some("tok-1")).unwrap();
            assert_eq!(auth.desktop_state_get("authToken").unwrap().as_deref(), Some("tok-1"));
            auth.desktop_state_set("authToken", Some("tok-2")).unwrap();
            auth.desktop_state_set("onboarded", Some("1")).unwrap();
        }
        {
            let auth = Auth::open(&dir).unwrap();
            assert_eq!(auth.desktop_state_get("authToken").unwrap().as_deref(), Some("tok-2"));
            assert_eq!(auth.desktop_state_get("onboarded").unwrap().as_deref(), Some("1"));
            auth.desktop_state_set("authToken", None).unwrap();
            assert_eq!(auth.desktop_state_get("authToken").unwrap(), None);
            assert_eq!(auth.desktop_state_get("onboarded").unwrap().as_deref(), Some("1"));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn delete_family_account_revokes_everything() {
        let dir = std::env::temp_dir().join(format!("timestack-auth-{}", random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        let auth = Auth::open(&dir).unwrap();
        let owner = auth.setup_owner("me", "secret123", "我").unwrap();
        let family = auth.create_account("wife", "老婆").unwrap();
        let (code, _) = auth.create_pair_code(&family.id).unwrap();
        let paired = auth.redeem_pair_code_for(&code, &family.id).unwrap();

        assert!(auth.delete_account("owner").is_err());
        auth.delete_account(&family.id).unwrap();

        assert!(auth.account(&family.id).unwrap().is_none());
        assert!(auth.session_account(&paired.token).unwrap().is_none());
        assert!(auth.list_accounts().unwrap().iter().all(|a| a.id != family.id));
        // 删掉后不能用旧配对码复活
        assert!(auth.redeem_pair_code_for(&code, &family.id).is_err());
        // 主人不受影响
        assert!(auth.session_account(&owner.token).unwrap().is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
