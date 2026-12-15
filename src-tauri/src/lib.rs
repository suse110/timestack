//! TimeStack 桌面端后端。
//! 只做一件事：把前端状态机的快照可靠地存进本地 SQLite。
//! 不含任何业务规则 —— 规则全部在前端 `src/core` 的状态机里，手机端和硬件端以后共用。

mod appfocus;
mod auth;
mod companion;

use appfocus::AppFocus;
use auth::{Account, Auth};
use companion::CompanionRegistry;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

pub type DbHandle = Arc<Mutex<Connection>>;

/// 当前 WebView2 用户数据目录：所有窗口共用同一份（main / mini / switch / acct-*）。
/// 正常放在数据根下的 `webview2`；如果该路径 WebView2 启动失败，会回退到系统默认目录。
struct WebviewDataDir(Mutex<PathBuf>);

/// 按账号懒加载 SQLite：主人沿用 time-stack.db，家人用 accounts/<id>.db。
/// 每个账号一个独立文件，避免任何一条 SQL 漏掉 account 条件就把数据串给别人。
pub struct DbRegistry {
    dir: PathBuf,
    conns: Mutex<HashMap<String, DbHandle>>,
    /// 已删除的账号：先拉黑再删文件，防止删除过程中被挂起的保存重新建库
    removed: Mutex<HashSet<String>>,
    /// 上次自动备份失败的原因（按账号）：设置页要能看见，不能只往 stderr 打一行
    last_backup_error: Mutex<HashMap<String, String>>,
    /// 正在切换数据目录：之后所有 get 都失败，防止挂起的保存往旧目录再写一份
    switching: Mutex<bool>,
}

impl DbRegistry {
    fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            conns: Mutex::new(HashMap::new()),
            removed: Mutex::new(HashSet::new()),
            last_backup_error: Mutex::new(HashMap::new()),
            switching: Mutex::new(false),
        }
    }

    fn path_for(&self, account_id: &str) -> PathBuf {
        if account_id == "owner" {
            self.dir.join("time-stack.db")
        } else {
            self.dir.join("accounts").join(format!("{account_id}.db"))
        }
    }

    pub(crate) fn attachment_dir(&self, account_id: &str) -> PathBuf {
        self.dir.join("attachments").join(account_id)
    }

    fn backup_dir(&self, account_id: &str) -> PathBuf {
        self.dir.join("backups").join(account_id)
    }
    fn get(&self, account_id: &str) -> Result<DbHandle, String> {
        if !valid_account_id(account_id) {
            return Err("账号不存在".into());
        }
        if *self.switching.lock().map_err(|e| e.to_string())? {
            return Err("数据目录正在切换，请重启应用".into());
        }
        if self
            .removed
            .lock()
            .map_err(|e| e.to_string())?
            .contains(account_id)
        {
            return Err("账号已删除".into());
        }
        let mut conns = self.conns.lock().map_err(|e| e.to_string())?;
        if let Some(handle) = conns.get(account_id) {
            return Ok(handle.clone());
        }
        let path = self.path_for(account_id);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let conn = Connection::open(&path).map_err(|e| e.to_string())?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
            .map_err(|e| e.to_string())?;
        init_db(&conn).map_err(|e| e.to_string())?;
        let handle: DbHandle = Arc::new(Mutex::new(conn));
        conns.insert(account_id.to_string(), handle.clone());
        Ok(handle)
    }

    /// 只关连接、不动文件：恢复损坏的库之前必须先把手里的连接放掉（Windows 上文件被占用时挪不动）。
    fn close(&self, account_id: &str) {
        if let Ok(mut conns) = self.conns.lock() {
            conns.remove(account_id);
        }
    }

    /// 拉黑账号：之后任何 `get` 都会失败，挂起的保存无法把库重新建出来。
    fn mark_removed(&self, account_id: &str) -> Result<(), String> {
        self.removed
            .lock()
            .map_err(|e| e.to_string())?
            .insert(account_id.to_string());
        Ok(())
    }

    /// 关闭连接并删除该账号的数据库文件（含 WAL/SHM）。
    fn remove_files(&self, account_id: &str) -> Result<(), String> {
        if !valid_account_id(account_id) || account_id == "owner" {
            return Err("账号不存在".into());
        }
        {
            let mut conns = self.conns.lock().map_err(|e| e.to_string())?;
            conns.remove(account_id);
        }
        let path = self.path_for(account_id);
        for suffix in ["", "-wal", "-shm"] {
            let p = PathBuf::from(format!("{}{suffix}", path.to_string_lossy()));
            if p.exists() {
                std::fs::remove_file(&p).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    /// WAL 全部落盘后断开所有连接：迁移数据目录前必须做，否则新目录里会缺最近的写入。
    fn checkpoint_and_close_all(&self) -> Result<(), String> {
        let mut conns = self.conns.lock().map_err(|e| e.to_string())?;
        for handle in conns.values() {
            if let Ok(conn) = handle.lock() {
                let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            }
        }
        // Arc 移除后文件句柄随之释放（调用方手里若还留着 clone，也只是只读句柄，不再写）
        conns.clear();
        Ok(())
    }

    /// 给当前库留一份备份，返回备份时间戳。
    /// with_attachments：连附件目录一起拷一份（恢复前留底用，错了能连图片一起退回去）。
    fn make_backup(
        &self,
        account_id: &str,
        conn: &Connection,
        with_attachments: bool,
        tz_offset_min: i64,
    ) -> Result<i64, String> {
        let dir = self.backup_dir(account_id);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let snapshot = read_snapshot(conn)?;
        let stamp = now_ms();
        let name = backup_name(stamp, &snapshot);
        let gz = gzip_bytes(snapshot.to_string().as_bytes())?;
        write_atomic(&dir.join(&name), &gz).map_err(|e| e.to_string())?;
        if with_attachments {
            // 附件留底是锦上添花：拷失败不影响这份数据备份
            let tmp = dir.join(format!("{}.tmp", attachment_backup_name(stamp)));
            let _ = copy_dir(&self.attachment_dir(account_id), &tmp);
            if std::fs::rename(&tmp, dir.join(attachment_backup_name(stamp))).is_err() {
                let _ = std::fs::remove_dir_all(&tmp);
            }
        }
        prune_backups(&dir, stamp, tz_offset_min);
        Ok(stamp)
    }

    /// 保存成功后调用：距上一份备份超过 1 小时才再备一份（保存本身代表有变化）。
    /// 失败不影响保存，但记下来给设置页看。
    fn maybe_backup(&self, account_id: &str, conn: &Connection, tz_offset_min: i64) {
        let dir = self.backup_dir(account_id);
        let newest = std::fs::read_dir(&dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| parse_backup_name(e.file_name().to_str()?).map(|(stamp, ..)| stamp))
            .max();
        if newest.is_some_and(|n| now_ms() - n < BACKUP_INTERVAL_MS) {
            return;
        }
        match self.make_backup(account_id, conn, false, tz_offset_min) {
            Ok(_) => {
                if let Ok(mut errors) = self.last_backup_error.lock() {
                    errors.remove(account_id);
                }
            }
            Err(e) => {
                eprintln!("自动备份失败（{account_id}）：{e}");
                if let Ok(mut errors) = self.last_backup_error.lock() {
                    errors.insert(account_id.to_string(), e);
                }
            }
        }
    }
}

/// 自动备份：距上一份 ≥ 1 小时才再备（保存即代表有变化）。
/// 保留最近 24 个「小时桶」里每桶最新的一份 + 最近 30 天里每天最新的一份。
const BACKUP_INTERVAL_MS: i64 = 60 * 60 * 1000;
const BACKUP_KEEP_HOURS: i64 = 24;
const BACKUP_KEEP_DAYS: i64 = 30;
/// 备份目录总大小上限：超出后从最老的开始删（最新 3 份永远保留）。
/// 54 份 × 约 1.7MB ≈ 92MB，300MB 是给历史大文件和附件留的余量。
const BACKUP_MAX_BYTES: u64 = 300 * 1024 * 1024;
/// 保存记录只留最近 200 条
const SAVE_LOG_KEEP: i64 = 200;
/// 保存被拒：库里版本和这次写入基于的版本对不上（前端据此停止保存并提示重新载入）
const ERR_STALE: &str = "STALE:";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 库版本号：每次保存 +1
fn db_rev(conn: &Connection) -> Result<i64, String> {
    Ok(conn
        .query_row("SELECT rev FROM db_meta WHERE id = 1", [], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or(0))
}

/// 备份文件名：b-<时间戳>-<方块数>-<任务数>-<记录数>-<提醒数>.json.gz
fn backup_name(stamp: i64, snapshot: &Value) -> String {
    format!(
        "b-{stamp}-{}-{}-{}-{}.json.gz",
        arr_len(snapshot, "slots"),
        arr_len(snapshot, "tasks"),
        arr_len(snapshot, "segments"),
        arr_len(snapshot, "alarms")
    )
}

fn attachment_backup_name(stamp: i64) -> String {
    format!("b-{stamp}-att")
}

/// gzip 压缩一份快照：体积约为明文 1/13，自带 CRC32，文件被截断能当场发现
fn gzip_bytes(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(data).map_err(|e| e.to_string())?;
    enc.finish().map_err(|e| e.to_string())
}

/// 读一份备份的明文内容：新的 `.json.gz` 解压，老的 `.json` 直读
fn read_backup_text(path: &Path) -> Result<String, String> {
    let raw = std::fs::read(path).map_err(|e| e.to_string())?;
    if path.extension().and_then(|e| e.to_str()) == Some("gz") {
        let mut out = String::new();
        GzDecoder::new(&raw[..])
            .read_to_string(&mut out)
            .map_err(|e| format!("备份解压失败：{e}"))?;
        Ok(out)
    } else {
        String::from_utf8(raw).map_err(|e| e.to_string())
    }
}

/// 原子写文件：先写同目录的临时文件，再改名覆盖。
/// 写到一半崩溃只会留下一个 .tmp（不会被当成备份），目标文件要么是旧的完整内容，要么是新的完整内容。
fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, data)?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

/// 解析备份文件名 → (时间戳, 方块数, 任务数, 记录数, 提醒数)；不是备份文件返回 None
/// 兼容新的 `.json.gz` 和旧版 `.json`。
fn parse_backup_name(name: &str) -> Option<(i64, i64, i64, i64, i64)> {
    let stem = name.strip_prefix("b-")?;
    let stem = stem
        .strip_suffix(".json.gz")
        .or_else(|| stem.strip_suffix(".json"))?;
    let mut parts = stem.split('-').map(str::parse::<i64>);
    let mut next = || parts.next()?.ok();
    let parsed = (next()?, next()?, next()?, next()?, next()?);
    if parts.next().is_some() {
        return None;
    }
    Some(parsed)
}

/// 备份所属的本地日期编号（tz_offset_min 是 JS 的 getTimezoneOffset：本地 = UTC - 偏移）
fn local_day(ms: i64, tz_offset_min: i64) -> i64 {
    (ms - tz_offset_min * 60_000).div_euclid(86_400_000)
}

/// 备份所属的本地小时编号
fn local_hour(ms: i64, tz_offset_min: i64) -> i64 {
    (ms - tz_offset_min * 60_000).div_euclid(3_600_000)
}

/// 保留哪些备份：最近 24 个小时桶里每桶最新一份 + 最近 30 天里每天最新一份。
/// 按时间从新到旧扫，遇到没见过的桶就留一份。老版 10 分钟档会在同一小时里塌成一份。
fn backups_to_keep(stamps: &[i64], now_ms: i64, tz_offset_min: i64) -> HashSet<i64> {
    let mut sorted = stamps.to_vec();
    sorted.sort_unstable_by(|a, b| b.cmp(a));
    let now_hour = local_hour(now_ms, tz_offset_min);
    let today = local_day(now_ms, tz_offset_min);
    let mut keep = HashSet::new();
    let mut seen_hours = HashSet::new();
    let mut seen_days = HashSet::new();
    for &stamp in &sorted {
        let hour = local_hour(stamp, tz_offset_min);
        let day = local_day(stamp, tz_offset_min);
        let keep_hour = now_hour - hour < BACKUP_KEEP_HOURS && seen_hours.insert(hour);
        let keep_day = today - day <= BACKUP_KEEP_DAYS && seen_days.insert(day);
        if keep_hour || keep_day {
            keep.insert(stamp);
        }
    }
    keep
}

/// 文件或目录占的字节数（目录递归累加；不存在算 0）
fn path_bytes(path: &Path) -> u64 {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => meta.len(),
        Ok(meta) if meta.is_dir() => std::fs::read_dir(path)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| path_bytes(&e.path()))
            .sum(),
        _ => 0,
    }
}

/// 一份备份（数据文件 + 可能存在的附件留底）占的字节数
fn backup_bytes(dir: &Path, name: &str, stamp: i64) -> u64 {
    path_bytes(&dir.join(name)) + path_bytes(&dir.join(attachment_backup_name(stamp)))
}

/// 按保留规则删旧备份；规则之内仍超过总量上限时，从最老的开始继续删（最新 3 份不动）。
/// 顺手清掉写一半崩掉留下的 `.tmp`。
fn prune_backups(dir: &Path, now_ms: i64, tz_offset_min: i64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(i64, String)> = Vec::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if name.ends_with(".tmp") {
            let path = entry.path();
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(&path);
            } else {
                let _ = std::fs::remove_file(&path);
            }
            continue;
        }
        if let Some((stamp, ..)) = parse_backup_name(&name) {
            files.push((stamp, name));
        }
    }
    files.sort_unstable_by(|a, b| b.0.cmp(&a.0)); // 新的在前

    // 同一时间戳同时存在明文和压缩版（上次压缩到一半崩溃）：压缩版为准，删掉明文
    let gz_stamps: HashSet<i64> = files
        .iter()
        .filter(|(_, name)| name.ends_with(".json.gz"))
        .map(|(stamp, _)| *stamp)
        .collect();
    files.retain(|(stamp, name)| {
        let duplicate = name.ends_with(".json") && gz_stamps.contains(stamp);
        if duplicate {
            let _ = std::fs::remove_file(dir.join(name));
        }
        !duplicate
    });

    let keep = backups_to_keep(
        &files.iter().map(|(stamp, _)| *stamp).collect::<Vec<_>>(),
        now_ms,
        tz_offset_min,
    );
    for (stamp, name) in &files {
        if keep.contains(stamp) {
            continue;
        }
        let _ = std::fs::remove_file(dir.join(name));
        let _ = std::fs::remove_dir_all(dir.join(attachment_backup_name(*stamp)));
    }

    let kept: Vec<(i64, String)> = files
        .into_iter()
        .filter(|(stamp, _)| keep.contains(stamp))
        .collect();
    let sizes: Vec<(i64, u64)> = kept
        .iter()
        .map(|(stamp, name)| (*stamp, backup_bytes(dir, name, *stamp)))
        .collect();
    for stamp in evictions_over_limit(&sizes, BACKUP_MAX_BYTES) {
        let Some((_, name)) = kept.iter().find(|(s, _)| *s == stamp) else {
            continue;
        };
        let _ = std::fs::remove_file(dir.join(name));
        let _ = std::fs::remove_dir_all(dir.join(attachment_backup_name(stamp)));
    }
}

/// 老的明文 `.json` 备份转成 `.json.gz`：先写压缩文件再删原文件，失败就保持原样。
/// 只在用户主动点「清理旧备份」时做——自动备份时压缩几十 MB 会卡住保存。
fn compress_legacy_backups(dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut done = 0;
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !name.starts_with("b-") || !name.ends_with(".json") || parse_backup_name(&name).is_none() {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(dir.join(&name)) else {
            continue;
        };
        let target = dir.join(format!("{name}.gz"));
        if gzip_bytes(text.as_bytes()).is_ok_and(|gz| write_atomic(&target, &gz).is_ok()) {
            let _ = std::fs::remove_file(dir.join(&name));
            done += 1;
        }
    }
    done
}

/// 在保留集合内，仍超过总量上限时按「从最老开始」挑出要删的时间戳（最新 3 份永远保留）。
/// sizes_newest_first：按时间从新到旧排列的 (时间戳, 字节数)。
fn evictions_over_limit(sizes_newest_first: &[(i64, u64)], max_bytes: u64) -> Vec<i64> {
    let mut total: u64 = sizes_newest_first.iter().map(|(_, b)| *b).sum();
    let mut out = Vec::new();
    for (idx, (stamp, bytes)) in sizes_newest_first.iter().enumerate() {
        if total <= max_bytes {
            break;
        }
        if idx < 3 {
            continue; // 最新 3 份永远留着，磁盘再紧也留个退路
        }
        total = total.saturating_sub(*bytes);
        out.push(*stamp);
    }
    out
}

/// 把 src 目录里的文件拷进 dst（只拷一层；src 不存在视为没东西可拷）
fn copy_dir(src: &Path, dst: &Path) -> Result<(), String> {
    let Ok(entries) = std::fs::read_dir(src) else {
        return Ok(());
    };
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !path.is_file() || !safe_file_name(name) {
            continue;
        }
        std::fs::copy(&path, dst.join(name)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 递归复制目录（含子目录）；src 不存在视为空目录
fn copy_tree(src: &Path, dst: &Path) -> Result<(), String> {
    if !src.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let target = dst.join(entry.file_name());
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue; // 不跟符号链接，避免复制出环
        }
        if ft.is_dir() {
            copy_tree(&path, &target)?;
        } else {
            std::fs::copy(&path, &target).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 递归复制目录：只补目标里不存在的文件，同名以目标为准（模板合并、旧布局迁移用）
fn copy_missing_tree(src: &Path, dst: &Path) -> Result<(), String> {
    if !src.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let target = dst.join(entry.file_name());
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            copy_missing_tree(&path, &target)?;
        } else if !target.exists() {
            std::fs::copy(&path, &target).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 数据根下属于应用数据的内容：主库/账号库 + 附件/备份/模板等子目录。
/// 不含 WebView2 目录（可重建缓存）和锚点 location.json。
const DB_FILES: [&str; 6] = [
    "time-stack.db",
    "time-stack.db-wal",
    "time-stack.db-shm",
    "auth.db",
    "auth.db-wal",
    "auth.db-shm",
];
const DATA_DIRS: [&str; 4] = ["accounts", "attachments", "backups", "templates"];
const WEBVIEW_DIR_NAME: &str = "webview2";
const MIGRATION_MARKER: &str = ".migrating-legacy";
const MIGRATION_STAGING: &str = ".migrating-legacy.tmp";

/// 复制整个数据根里的应用数据（供换目录 / 恢复默认 / 旧布局迁移共用）
fn copy_app_data(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for name in DB_FILES {
        let from = src.join(name);
        if from.exists() {
            std::fs::copy(&from, dst.join(name)).map_err(|e| format!("复制 {name} 失败：{e}"))?;
        }
    }
    for sub in DATA_DIRS {
        copy_tree(&src.join(sub), &dst.join(sub))?;
    }
    Ok(())
}

/// 数据根里应用数据占用的字节数：排除 WebView2 缓存、锚点文件和迁移临时文件
fn app_data_bytes(root: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(root) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| {
            let raw = entry.file_name();
            let Some(name) = raw.to_str() else {
                return false;
            };
            !matches!(
                name,
                WEBVIEW_DIR_NAME | "location.json" | MIGRATION_MARKER | MIGRATION_STAGING
            )
        })
        .map(|entry| path_bytes(&entry.path()))
        .sum()
}

fn dir_nonempty(path: &Path) -> bool {
    std::fs::read_dir(path)
        .map(|mut it| it.next().is_some())
        .unwrap_or(false)
}

/// 目录里是否已经有应用数据（模板不算：旧版模板固定目录可能已存在）
fn has_app_data(root: &Path) -> bool {
    root.join("time-stack.db").exists()
        || root.join("auth.db").exists()
        || ["accounts", "attachments", "backups"]
            .iter()
            .any(|name| dir_nonempty(&root.join(name)))
}

/// 复制出来的主库做一次完整性检查（没有主库则视为通过）
fn staged_db_ok(staging: &Path) -> bool {
    let db = staging.join("time-stack.db");
    if !db.exists() {
        return true;
    }
    let Ok(conn) = Connection::open(&db) else {
        return false;
    };
    conn.query_row("PRAGMA quick_check(1)", [], |r| r.get::<_, String>(0))
        .is_ok_and(|s| s == "ok")
}

/// 账号 id 只允许主人固定值或 u-<12 位十六进制>，避免前端传任意路径
fn valid_account_id(account_id: &str) -> bool {
    account_id == "owner"
        || (account_id.starts_with("u-")
            && account_id.len() == 14
            && account_id[2..].chars().all(|c| c.is_ascii_hexdigit()))
}

/// 账号 id 的窗口 label：主人用 main，家人用 acct-<id>
fn window_label_for(account_id: &str) -> String {
    if account_id == "owner" {
        "main".to_string()
    } else {
        format!("acct-{account_id}")
    }
}

fn account_id_for_label(label: &str) -> String {
    label.strip_prefix("acct-").unwrap_or("owner").to_string()
}

/// 当前窗口属于哪个账号（数据命令一律以此为准，不信任前端传值）。
fn caller_account(window: &tauri::WebviewWindow) -> String {
    account_id_for_label(window.label())
}

/// 校验前端传的 accountId 与窗口所属账号一致；不一致直接拒绝。
fn require_caller(window: &tauri::WebviewWindow, account_id: &str) -> Result<String, String> {
    let caller = caller_account(window);
    if caller != account_id {
        return Err(format!("账号不匹配：当前窗口属于 {caller}"));
    }
    Ok(caller)
}

/// 账号目录、配对、程序采集等主人专属操作只允许主人窗口调用。
fn require_owner_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    if caller_account(window) != "owner" {
        return Err("只有主人窗口可以执行此操作".into());
    }
    Ok(())
}

struct SegRow {
    id: String,
    start_ms: i64,
    end_ms: i64,
    slot_id: String,
    slot_name: String,
    item_name: String,
    session_id: String,
    note: String,
    note_at: Option<i64>,
    ai_meta: Option<String>,
    attachments: Option<String>,
}

static ATTACH_SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) fn safe_file_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && name.len() <= 180
}

fn str(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn num(v: &Value, key: &str) -> i64 {
    v.get(key).and_then(Value::as_i64).unwrap_or(0)
}

fn arr_len(v: &Value, key: &str) -> usize {
    v.get(key).and_then(Value::as_array).map(|a| a.len()).unwrap_or(0)
}

/// 看起来像「还没读完库的内存」：什么都没有，连会话序号都是 0。
/// 正常用过的库不可能长这样，所以拿它当「空快照」的指纹，用来拦住误清库。
fn looks_like_unloaded(s: &Value) -> bool {
    arr_len(s, "slots") == 0
        && arr_len(s, "tasks") == 0
        && arr_len(s, "alarms") == 0
        && arr_len(s, "segments") == 0
        && arr_len(s, "stack") == 0
        && s.get("active").map(|v| v.is_null()).unwrap_or(true)
        && s.get("sessionSeq").and_then(Value::as_i64).unwrap_or(0) == 0
}

/// 库里现在有没有数据（方块 / 片段 / 任务 / 提醒 / 会话序号）
fn db_has_data(conn: &Connection) -> Result<bool, String> {
    let count = |table: &str| -> Result<i64, String> {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .map_err(|e| e.to_string())
    };
    let seq: i64 = conn
        .query_row("SELECT data FROM runtime_state WHERE id = 1", [], |r| {
            r.get::<_, String>(0)
        })
        .optional()
        .map_err(|e| e.to_string())?
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("sessionSeq").and_then(Value::as_i64))
        .unwrap_or(0);
    Ok(count("slots")? > 0
        || count("segments")? > 0
        || count("tasks")? > 0
        || count("alarms")? > 0
        || seq > 0)
}

fn init_db(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS slots(
            id TEXT PRIMARY KEY,
            sort INTEGER NOT NULL,
            data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS segments(
            id TEXT PRIMARY KEY,
            start_ms INTEGER NOT NULL,
            end_ms INTEGER NOT NULL,
            slot_id TEXT NOT NULL,
            slot_name TEXT NOT NULL,
            item_name TEXT NOT NULL,
            session_id TEXT NOT NULL,
            note TEXT NOT NULL,
            note_at INTEGER,
            ai_meta TEXT,
            attachments TEXT NOT NULL DEFAULT '[]'
        );
        CREATE INDEX IF NOT EXISTS idx_segments_start ON segments(start_ms);
        -- 迷你条 / 区间查询要按「结束时间」筛：只有 start 索引时 SELECT ... WHERE end_ms > x
        -- 得把整张表扫一遍，10 万行要几十毫秒
        CREATE INDEX IF NOT EXISTS idx_segments_end ON segments(end_ms);
        CREATE TABLE IF NOT EXISTS runtime_state(
            id INTEGER PRIMARY KEY CHECK (id = 1),
            data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS app_events(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            start_ms INTEGER NOT NULL,
            end_ms INTEGER NOT NULL,
            app TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            afk INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_app_events_start ON app_events(start_ms);
        CREATE TABLE IF NOT EXISTS settings(
            id INTEGER PRIMARY KEY CHECK (id = 1),
            data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS db_meta(
            id INTEGER PRIMARY KEY CHECK (id = 1),
            rev INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO db_meta (id, rev) VALUES (1, 0);
        CREATE TABLE IF NOT EXISTS tasks(
            id TEXT PRIMARY KEY,
            sort INTEGER NOT NULL,
            data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS alarms(
            id TEXT PRIMARY KEY,
            sort INTEGER NOT NULL,
            data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS save_log(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            at_ms INTEGER NOT NULL,
            rev INTEGER NOT NULL,
            window TEXT NOT NULL,
            slots INTEGER NOT NULL,
            tasks INTEGER NOT NULL,
            segments INTEGER NOT NULL,
            alarms INTEGER NOT NULL,
            forced INTEGER NOT NULL DEFAULT 0
        );
        "#,
    )?;
    // 旧库升级：忽略「列已存在」错误
    let _ = conn.execute(
        "ALTER TABLE segments ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'",
        [],
    );
    // 备注写入/修改时间（毫秒）；旧记录为 NULL，前端不显示时间
    let _ = conn.execute("ALTER TABLE segments ADD COLUMN note_at INTEGER", []);
    migrate_runtime(conn)?;
    Ok(())
}

/// 旧库升级：任务和提醒原来整块塞在 runtime_state 的 JSON 里，现在按 id 拆成独立表。
/// 只要 JSON 里还带着这两个键，就以 JSON 为准重写表并删掉键
/// （这样「新版存过 → 退回旧版又存过」的库也不会留下旧版删不掉的任务）。
fn migrate_runtime(conn: &Connection) -> rusqlite::Result<()> {
    let raw: Option<String> = conn
        .query_row("SELECT data FROM runtime_state WHERE id = 1", [], |r| r.get(0))
        .optional()?;
    let Some(raw) = raw else {
        return Ok(());
    };
    let Ok(mut v) = serde_json::from_str::<Value>(&raw) else {
        return Ok(());
    };
    let Some(map) = v.as_object_mut() else {
        return Ok(());
    };
    if !map.contains_key("tasks") && !map.contains_key("alarms") {
        return Ok(());
    }
    let legacy = [("tasks", map.remove("tasks")), ("alarms", map.remove("alarms"))];
    let tx = conn.unchecked_transaction()?;
    for (table, items) in legacy {
        tx.execute(&format!("DELETE FROM {table}"), [])?;
        for (i, item) in items
            .as_ref()
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .enumerate()
        {
            let id = str(item, "id");
            if id.is_empty() {
                continue;
            }
            tx.execute(
                &format!("INSERT INTO {table} (id, sort, data) VALUES (?1, ?2, ?3)"),
                params![id, i as i64, item.to_string()],
            )?;
        }
    }
    tx.execute(
        "UPDATE runtime_state SET data = ?1 WHERE id = 1",
        params![v.to_string()],
    )?;
    tx.commit()
}

/// 导出文本到系统下载目录，重名自动加序号，返回完整路径。
/// WebView2 里 `a[download]` + blob 会被静默吞掉（点了没反应），所以导出统一走后端写文件。
#[tauri::command]
fn export_text_file(app: tauri::AppHandle, name: String, content: String) -> Result<String, String> {
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().document_dir())
        .map_err(|e| e.to_string())?;
    let base = std::path::Path::new(&name);
    let stem = base.file_stem().and_then(|s| s.to_str()).unwrap_or("export");
    let ext = base.extension().and_then(|s| s.to_str());
    let mut path = dir.join(&name);
    for i in 2..1000 {
        if !path.exists() {
            break;
        }
        path = match ext {
            Some(ext) => dir.join(format!("{stem} ({i}).{ext}")),
            None => dir.join(format!("{stem} ({i})")),
        };
    }
    std::fs::write(&path, content.as_bytes()).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

fn attachment_ext(ext: &str) -> Result<&'static str, String> {
    match ext.trim_start_matches('.').to_ascii_lowercase().as_str() {
        "png" => Ok("png"),
        "jpg" | "jpeg" => Ok("jpg"),
        "webp" => Ok("webp"),
        _ => Err("只支持 png / jpg / webp 图片".into()),
    }
}

#[tauri::command]
fn attachment_save(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    ext: String,
    bytes: Vec<u8>,
    thumb: Vec<u8>,
) -> Result<Value, String> {
    require_caller(&window, &account_id)?;
    let ext = attachment_ext(&ext)?;
    if bytes.is_empty() || bytes.len() > 25 * 1024 * 1024 {
        return Err("图片为空或超过 25MB".into());
    }
    if thumb.len() > 4 * 1024 * 1024 {
        return Err("缩略图过大".into());
    }
    let dir = db.attachment_dir(&account_id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = ATTACH_SEQ.fetch_add(1, Ordering::Relaxed);
    let base = format!("{stamp}_{seq}");
    let file = format!("{base}.{ext}");
    let thumb_file = format!("{base}_thumb.{ext}");
    std::fs::write(dir.join(&file), &bytes).map_err(|e| e.to_string())?;
    if !thumb.is_empty() {
        std::fs::write(dir.join(&thumb_file), &thumb).map_err(|e| e.to_string())?;
    }
    Ok(json!({
        "file": file,
        "thumb": if thumb.is_empty() { Value::Null } else { Value::String(thumb_file) },
        "size": bytes.len(),
    }))
}

#[tauri::command]
fn attachment_read(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    file: String,
) -> Result<String, String> {
    require_caller(&window, &account_id)?;
    if !safe_file_name(&file) {
        return Err("附件路径不合法".into());
    }
    let path = db.attachment_dir(&account_id).join(&file);
    let data = std::fs::read(path).map_err(|e| e.to_string())?;
    Ok(B64.encode(data))
}

#[tauri::command]
fn attachment_delete(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    file: String,
    thumb: Option<String>,
) -> Result<(), String> {
    require_caller(&window, &account_id)?;
    if !safe_file_name(&file) {
        return Err("附件路径不合法".into());
    }
    let dir = db.attachment_dir(&account_id);
    let _ = std::fs::remove_file(dir.join(&file));
    if let Some(t) = thumb.filter(|t| safe_file_name(t)) {
        let _ = std::fs::remove_file(dir.join(t));
    }
    Ok(())
}

#[tauri::command]
async fn export_backup_zip(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    snapshot: Value,
    name: String,
) -> Result<String, String> {
    require_caller(&window, &account_id)?;
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().document_dir())
        .map_err(|e| e.to_string())?;
    let base = Path::new(&name);
    let stem = base.file_stem().and_then(|s| s.to_str()).unwrap_or("timestack-backup");
    let mut path = dir.join(&name);
    for i in 2..1000 {
        if !path.exists() {
            break;
        }
        path = dir.join(format!("{stem} ({i}).zip"));
    }
    let file = std::fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipWriter::new(file);
    let opts = zip::write::FileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    zip.start_file("data.json", opts).map_err(|e| e.to_string())?;
    zip.write_all(snapshot.to_string().as_bytes())
        .map_err(|e| e.to_string())?;
    let att_dir = db.attachment_dir(&account_id);
    if let Ok(entries) = std::fs::read_dir(&att_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let Some(name) = p.file_name().and_then(|n| n.to_str()) else { continue };
            if !safe_file_name(name) {
                continue;
            }
            zip.start_file(format!("attachments/{name}"), opts)
                .map_err(|e| e.to_string())?;
            let data = std::fs::read(&p).map_err(|e| e.to_string())?;
            zip.write_all(&data).map_err(|e| e.to_string())?;
        }
    }
    zip.finish().map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

#[tauri::command]
async fn restore_backup_zip(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    bytes: Vec<u8>,
) -> Result<Value, String> {
    require_caller(&window, &account_id)?;
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
    let mut snapshot: Option<Value> = None;
    let dir = db.attachment_dir(&account_id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().to_string();
        if name == "data.json" {
            let mut text = String::new();
            entry.read_to_string(&mut text).map_err(|e| e.to_string())?;
            snapshot = Some(serde_json::from_str(&text).map_err(|e| e.to_string())?);
        } else if let Some(rest) = name.strip_prefix("attachments/") {
            if !safe_file_name(rest) {
                continue;
            }
            let mut data = Vec::new();
            entry.read_to_end(&mut data).map_err(|e| e.to_string())?;
            std::fs::write(dir.join(rest), data).map_err(|e| e.to_string())?;
        }
    }
    snapshot.ok_or_else(|| "备份里没有 data.json".to_string())
}

fn collect_attachment_refs(v: &Value, out: &mut HashSet<String>) {
    match v {
        Value::Object(map) => {
            for (k, val) in map {
                if k == "file" || k == "thumb" {
                    if let Some(s) = val.as_str() {
                        if safe_file_name(s) {
                            out.insert(s.to_string());
                        }
                    }
                } else {
                    collect_attachment_refs(val, out);
                }
            }
        }
        Value::Array(list) => {
            for v in list {
                collect_attachment_refs(v, out);
            }
        }
        _ => {}
    }
}

/// 库里被引用的附件文件名：片段 / 任务备注 / 当前计时与挂起栈。
/// 只查这三处，不拼整份快照。
fn attachment_refs(conn: &Connection) -> Result<HashSet<String>, String> {
    let mut refs = HashSet::new();
    // 片段：绝大多数行是 '[]'，直接过滤掉，避免解析 10 万次
    let mut stmt = conn
        .prepare("SELECT attachments FROM segments WHERE attachments IS NOT NULL AND attachments <> '[]'")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let raw = row.map_err(|e| e.to_string())?;
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            collect_attachment_refs(&v, &mut refs);
        }
    }
    drop(stmt);
    // 任务备注的附件
    let mut stmt = conn
        .prepare("SELECT data FROM tasks")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let raw = row.map_err(|e| e.to_string())?;
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(list) = v.get("attachments") {
                collect_attachment_refs(list, &mut refs);
            }
        }
    }
    drop(stmt);
    // 当前计时 / 挂起栈上的附件
    if let Some(raw) = conn
        .query_row("SELECT data FROM runtime_state WHERE id = 1", [], |r| {
            r.get::<_, String>(0)
        })
        .optional()
        .map_err(|e| e.to_string())?
    {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            collect_attachment_refs(&v, &mut refs);
        }
    }
    Ok(refs)
}

/// 启动时清理未被当前数据引用的附件文件（取消编辑、删任务、恢复备份后的残留）。
/// 引用集合直接在 Rust 侧从库里取，不再在启动路径上拼一遍整份快照。
#[tauri::command]
async fn attachment_cleanup(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
) -> Result<u64, String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let refs = {
        let conn = handle.lock().map_err(|e| e.to_string())?;
        attachment_refs(&conn)?
    };
    let dir = db.attachment_dir(&account_id);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(0);
    };
    let mut removed = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if !refs.contains(name) {
            if std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }
    Ok(removed)
}

/// 把库里的方块 / 记录 / 任务 / 提醒 / 运行现场拼成前端要的那份快照
fn read_snapshot(conn: &Connection) -> Result<Value, String> {
    let rows_of = |sql: &str| -> Result<Vec<Value>, String> {
        let mut out: Vec<Value> = Vec::new();
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            out.push(serde_json::from_str(&row.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?);
        }
        Ok(out)
    };
    let slots = rows_of("SELECT data FROM slots ORDER BY sort")?;
    let tasks = rows_of("SELECT data FROM tasks ORDER BY sort, id")?;
    let alarms = rows_of("SELECT data FROM alarms ORDER BY sort, id")?;

    let mut segments: Vec<Value> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, start_ms, end_ms, slot_id, slot_name, item_name, session_id, note, note_at, ai_meta, attachments FROM segments ORDER BY start_ms")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(SegRow {
                    id: r.get(0)?,
                    start_ms: r.get(1)?,
                    end_ms: r.get(2)?,
                    slot_id: r.get(3)?,
                    slot_name: r.get(4)?,
                    item_name: r.get(5)?,
                    session_id: r.get(6)?,
                    note: r.get(7)?,
                    note_at: r.get(8)?,
                    ai_meta: r.get(9)?,
                    attachments: r.get(10)?,
                })
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let s = row.map_err(|e| e.to_string())?;
            let ai_meta: Value = s
                .ai_meta
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or(Value::Null);
            let attachments: Value = s
                .attachments
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or_else(|| json!([]));
            segments.push(json!({
                "id": s.id,
                "startMs": s.start_ms,
                "endMs": s.end_ms,
                "slotId": s.slot_id,
                "slotName": s.slot_name,
                "itemName": s.item_name,
                "sessionId": s.session_id,
                "note": s.note,
                "noteAt": s.note_at,
                "attachments": attachments,
                "aiMeta": ai_meta,
            }));
        }
    }

    let runtime: Value = conn
        .query_row("SELECT data FROM runtime_state WHERE id = 1", [], |r| r.get::<_, String>(0))
        .optional()
        .map_err(|e| e.to_string())?
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({ "active": null, "stack": [], "sessionSeq": 0 }));

    Ok(json!({
        "slots": slots,
        "tasks": tasks,
        "alarms": alarms,
        "segments": segments,
        "active": runtime.get("active").cloned().unwrap_or(Value::Null),
        "stack": runtime.get("stack").cloned().unwrap_or_else(|| json!([])),
        "sessionSeq": runtime.get("sessionSeq").cloned().unwrap_or(json!(0)),
        "focus": runtime.get("focus").cloned().unwrap_or(Value::Null),
        "focusSessions": runtime.get("focusSessions").cloned().unwrap_or_else(|| json!([])),
    }))
}

/// 前端启动时调用：读回快照和库版本号（之后每次保存都带着这个版本号）
/// 库是不是坏了：quick_check 能过、且不是「文件不是数据库 / 映像损坏」才算好。
/// 只认这两类错误；被别的进程占用、权限问题一律不当损坏，免得误触发恢复。
fn db_is_corrupt(conn: &Connection) -> bool {
    match conn.query_row("PRAGMA quick_check(1)", [], |r| r.get::<_, String>(0)) {
        Ok(s) => s != "ok",
        Err(rusqlite::Error::SqliteFailure(e, _)) => {
            matches!(e.code, rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
        }
        Err(_) => false,
    }
}

/// 库损坏后的自愈：坏文件挪开保留（不删），用最新一份能解析的备份在原地重建一个干净的库。
/// 返回（备份文件名, 备份时间戳, 挪开的坏文件路径）；没有可用备份或重建失败返回 None，调用方继续报错。
fn recover_from_backup(db: &DbRegistry, account_id: &str) -> Option<(String, i64, String)> {
    let dir = db.backup_dir(account_id);
    let mut files: Vec<(i64, String)> = std::fs::read_dir(&dir)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_str()?.to_string();
            Some((parse_backup_name(&name)?.0, name))
        })
        .collect();
    files.sort_by(|a, b| b.0.cmp(&a.0)); // 新的在前

    // 挑最新一份「能解析且有方块」的备份；半截文件直接跳过
    let mut picked: Option<(Value, String, i64)> = None;
    for (stamp, name) in &files {
        let Ok(raw) = read_backup_text(&dir.join(name)) else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&raw) else { continue };
        if v.get("slots").and_then(Value::as_array).is_some_and(|s| !s.is_empty()) {
            picked = Some((v, name.clone(), *stamp));
            break;
        }
    }
    let (snapshot, name, stamp) = picked?;

    // 先在临时位置把库建好：写成功才换文件，换之前失败不会留下一个空库
    let path = db.path_for(account_id);
    let tmp = PathBuf::from(format!("{}.recover", path.to_string_lossy()));
    let _ = std::fs::remove_file(&tmp);
    {
        let mut conn = Connection::open(&tmp).ok()?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;").ok()?;
        init_db(&conn).ok()?;
        save_snapshot(&mut conn, &snapshot, &[], true, None, "recover").ok()?;
    }

    // 关掉连接再换文件；别的窗口可能还攥着连接，挪不动就重试几次
    db.close(account_id);
    let bad = format!("{}.corrupt-{}", path.to_string_lossy(), now_ms());
    let mut moved = false;
    for _ in 0..10 {
        if std::fs::rename(&path, &bad).is_ok() {
            moved = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(150));
    }
    if !moved {
        let _ = std::fs::remove_file(&tmp);
        return None;
    }
    // 旧库的 WAL/SHM 必须一起挪走：留在原地会被新库当成自己的日志
    for suffix in ["-wal", "-shm"] {
        let side = PathBuf::from(format!("{}{suffix}", path.to_string_lossy()));
        if side.exists() {
            let _ = std::fs::rename(&side, format!("{bad}{suffix}"));
        }
    }
    if std::fs::rename(&tmp, &path).is_err() {
        // 换不回去：把坏库放回原位，保持原样报错
        let _ = std::fs::rename(&bad, &path);
        let _ = std::fs::remove_file(&tmp);
        return None;
    }
    for suffix in ["-wal", "-shm"] {
        let from = PathBuf::from(format!("{}{suffix}", tmp.to_string_lossy()));
        if from.exists() {
            let _ = std::fs::rename(&from, PathBuf::from(format!("{}{suffix}", path.to_string_lossy())));
        }
    }
    Some((name, stamp, bad))
}

/// 注：重命令一律 async —— Tauri 里同步命令跑在主线程，读库 + 拼 20MB JSON 会把
/// 界面（以及所有窗口的 IPC）卡住几百毫秒；async 命令跑在运行时线程池。
#[tauri::command]
async fn db_load(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
) -> Result<Value, String> {
    require_caller(&window, &account_id)?;
    // 启动先体检：库坏了就自动从最新一份备份自愈，而不是只报错让用户干等
    let corrupt = match db.get(&account_id) {
        Ok(handle) => {
            let conn = handle.lock().map_err(|e| e.to_string())?;
            db_is_corrupt(&conn)
        }
        // 连库都打不开：多半是文件本身坏了（不是数据库），也可能是被占用 / 没权限
        Err(_) => match Connection::open(db.path_for(&account_id)) {
            Ok(conn) => db_is_corrupt(&conn),
            Err(_) => false,
        },
    };
    let mut recovered = Value::Null;
    if corrupt {
        let (file, created_ms, bad) = recover_from_backup(&db, &account_id)
            .ok_or("数据库已损坏，且没有可用的备份可以恢复（损坏的文件原样保留）")?;
        recovered = json!({ "file": file, "createdMs": created_ms, "corruptFile": bad });
    }
    let handle = db.get(&account_id)?;
    let conn = handle.lock().map_err(|e| e.to_string())?;
    Ok(json!({ "rev": db_rev(&conn)?, "snapshot": read_snapshot(&conn)?, "recovered": recovered }))
}

/// 迷你条专用快照：只算它真正要显示的那点东西。
/// 以前迷你条跟主窗一样调 db_load 拿整份快照（10 万片段 ≈ 20MB JSON），
/// 打开迷你条要解析一遍全库，主窗启动时也白等一次 IPC。这里只有几 KB。
#[tauri::command]
async fn mini_snapshot(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    day_start_ms: i64,
    week_start_ms: i64,
    now_ms: i64,
) -> Result<Value, String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let conn = handle.lock().map_err(|e| e.to_string())?;
    mini_snapshot_data(&conn, day_start_ms, week_start_ms, now_ms)
}

fn mini_snapshot_data(
    conn: &Connection,
    day_start_ms: i64,
    week_start_ms: i64,
    now_ms: i64,
) -> Result<Value, String> {
    let runtime: Value = conn
        .query_row("SELECT data FROM runtime_state WHERE id = 1", [], |r| r.get::<_, String>(0))
        .optional()
        .map_err(|e| e.to_string())?
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({ "active": null, "stack": [] }));
    let active = runtime.get("active").cloned().unwrap_or(Value::Null);

    // 今天的片段（裁剪到现在为止），迷你条底部时间轴用
    let mut today: Vec<Value> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT MAX(start_ms, ?1), MIN(end_ms, ?2), slot_id
                 FROM segments WHERE end_ms > ?1 AND start_ms < ?2 ORDER BY start_ms",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![day_start_ms, now_ms], |r| {
                Ok(json!({
                    "startMs": r.get::<_, i64>(0)?,
                    "endMs": r.get::<_, i64>(1)?,
                    "slotId": r.get::<_, String>(2)?,
                }))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            today.push(row.map_err(|e| e.to_string())?);
        }
    }

    let slot_ms = |slot_id: &str, from_ms: i64| -> i64 {
        conn.query_row(
            "SELECT COALESCE(SUM(MIN(end_ms, ?2) - MAX(start_ms, ?1)), 0)
             FROM segments WHERE slot_id = ?3 AND start_ms < ?2 AND end_ms > ?1",
            params![from_ms, now_ms, slot_id],
            |r| r.get(0),
        )
        .unwrap_or(0)
    };
    let active_slot = active.get("slotId").and_then(Value::as_str);
    let (today_ms, week_ms) = match active_slot {
        Some(id) => (slot_ms(id, day_start_ms), slot_ms(id, week_start_ms)),
        None => (0, 0),
    };

    let last_end: Option<i64> = conn
        .query_row(
            "SELECT MAX(end_ms) FROM segments WHERE end_ms <= ?1",
            params![now_ms],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;

    let mut slots: Vec<Value> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT data FROM slots ORDER BY sort")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            let raw = row.map_err(|e| e.to_string())?;
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                slots.push(v);
            }
        }
    }

    Ok(json!({
        "active": active,
        "stack": runtime.get("stack").cloned().unwrap_or_else(|| json!([])),
        "slots": slots,
        "todaySegments": today,
        "activeSlotTodayMs": today_ms,
        "activeSlotWeekMs": week_ms,
        "lastEndMs": last_end,
    }))
}

/// 快速切换面板的数据：方块/子项 + 正在计时 + 挂起栈 + 最近用过的子项 + 今日计划任务。
/// 「最近」只看最近 400 段，不搬整份历史。
#[tauri::command]
async fn switch_data(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    today_key: String,
) -> Result<Value, String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let conn = handle.lock().map_err(|e| e.to_string())?;

    let mut slots: Vec<Value> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT data FROM slots ORDER BY sort")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            let raw = row.map_err(|e| e.to_string())?;
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                slots.push(v);
            }
        }
    }

    let runtime: Value = conn
        .query_row("SELECT data FROM runtime_state WHERE id = 1", [], |r| {
            r.get::<_, String>(0)
        })
        .optional()
        .map_err(|e| e.to_string())?
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({ "active": null, "stack": [] }));

    // 最近用过的子项（同一子项只留最后一次）
    let mut recent: Vec<Value> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT slot_id, slot_name, item_name, end_ms
                 FROM segments ORDER BY end_ms DESC LIMIT 400",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut seen: HashSet<String> = HashSet::new();
        for row in rows {
            let (slot_id, slot_name, item_name, last_end_ms) = row.map_err(|e| e.to_string())?;
            if !seen.insert(format!("{slot_id}\u{1}{item_name}")) {
                continue;
            }
            recent.push(json!({
                "slotId": slot_id,
                "slotName": slot_name,
                "itemName": item_name,
                "lastEndMs": last_end_ms,
            }));
            if recent.len() >= 8 {
                break;
            }
        }
    }

    // 今日计划任务（未完成）：按计划时间排，最多 60 条
    let mut tasks: Vec<Value> = Vec::new();
    {
        let names: HashMap<String, String> = slots
            .iter()
            .filter_map(|s| {
                Some((
                    s.get("id")?.as_str()?.to_string(),
                    s.get("name")?.as_str()?.to_string(),
                ))
            })
            .collect();
        let mut stmt = conn
            .prepare("SELECT data FROM tasks")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            let raw = row.map_err(|e| e.to_string())?;
            let Ok(v) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            if v.get("done").and_then(Value::as_bool).unwrap_or(false) {
                continue;
            }
            if v.get("plannedDate").and_then(Value::as_str) != Some(today_key.as_str()) {
                continue;
            }
            let category = v.get("categoryId").and_then(Value::as_str).unwrap_or("");
            tasks.push(json!({
                "id": v.get("id").and_then(Value::as_str).unwrap_or(""),
                "text": v.get("text").and_then(Value::as_str).unwrap_or(""),
                "categoryId": v.get("categoryId").cloned().unwrap_or(Value::Null),
                "slotName": names.get(category).cloned().unwrap_or_else(|| "未分类".to_string()),
                "plannedMin": v.get("plannedMin").and_then(Value::as_i64),
            }));
            if tasks.len() >= 60 {
                break;
            }
        }
        tasks.sort_by_key(|t| {
            t.get("plannedMin")
                .and_then(Value::as_i64)
                .unwrap_or(24 * 60)
        });
    }

    Ok(json!({
        "slots": slots,
        "active": runtime.get("active").cloned().unwrap_or(Value::Null),
        "stack": runtime.get("stack").cloned().unwrap_or_else(|| json!([])),
        "recent": recent,
        "tasks": tasks,
    }))
}

/// 只读查询某个时间范围内的片段：报表/历史页不必把全部记录搬进前端。
#[tauri::command]
async fn db_segments_range(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    start_ms: i64,
    end_ms: i64,
) -> Result<Value, String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let conn = handle.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, start_ms, end_ms, slot_id, slot_name, item_name, session_id, note, note_at, ai_meta, attachments
             FROM segments WHERE end_ms > ?1 AND start_ms < ?2 ORDER BY start_ms",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![start_ms, end_ms], |r| {
            Ok(SegRow {
                id: r.get(0)?,
                start_ms: r.get(1)?,
                end_ms: r.get(2)?,
                slot_id: r.get(3)?,
                slot_name: r.get(4)?,
                item_name: r.get(5)?,
                session_id: r.get(6)?,
                note: r.get(7)?,
                note_at: r.get(8)?,
                ai_meta: r.get(9)?,
                attachments: r.get(10)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut segments: Vec<Value> = Vec::new();
    for row in rows {
        let s = row.map_err(|e| e.to_string())?;
        let ai_meta: Value = s
            .ai_meta
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or(Value::Null);
        let attachments: Value = s
            .attachments
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_else(|| json!([]));
        segments.push(json!({
            "id": s.id,
            "startMs": s.start_ms,
            "endMs": s.end_ms,
            "slotId": s.slot_id,
            "slotName": s.slot_name,
            "itemName": s.item_name,
            "sessionId": s.session_id,
            "note": s.note,
            "noteAt": s.note_at,
            "attachments": attachments,
            "aiMeta": ai_meta,
        }));
    }
    Ok(json!(segments))
}

/// 按 id 整表同步：快照里有的写入 / 更新，快照里没有的删掉（sort 记数组顺序，读回来顺序不变）
fn sync_table(tx: &Connection, table: &str, items: Option<&Vec<Value>>) -> Result<(), String> {
    // 字段缺失（None）表示本次没改这张表，跳过；空数组才表示清空
    let items = match items {
        Some(v) => v,
        None => return Ok(()),
    };
    let mut current: HashSet<String> = HashSet::new();
    let mut stmt = tx
        .prepare(&format!(
            "INSERT INTO {table} (id, sort, data) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET sort = excluded.sort, data = excluded.data"
        ))
        .map_err(|e| e.to_string())?;
    for (i, item) in items.iter().filter(|v| !v.is_null()).enumerate() {
        let id = str(item, "id");
        if id.is_empty() {
            continue;
        }
        current.insert(id.clone());
        stmt.execute(params![id, i as i64, item.to_string()])
            .map_err(|e| e.to_string())?;
    }
    let existing: Vec<String> = {
        let mut sel = tx
            .prepare(&format!("SELECT id FROM {table}"))
            .map_err(|e| e.to_string())?;
        let rows = sel
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
    };
    for id in existing {
        if !current.contains(&id) {
            tx.execute(&format!("DELETE FROM {table} WHERE id = ?1"), params![id])
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 把一份快照写进库：方块整表替换，片段按 id 增量写入，任务 / 提醒按 id 同步，运行现场单独存一行。
/// base_rev：这次写入基于哪个库版本；对不上说明别的窗口 / 进程已经改过库，拒绝覆盖。
/// 返回写入后的库版本号。
fn save_snapshot(
    conn: &mut Connection,
    s: &Value,
    deleted_segment_ids: &[String],
    forced: bool,
    base_rev: Option<i64>,
    window_label: &str,
) -> Result<i64, String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let rev = db_rev(&tx)?;

    if !forced {
        // 防覆盖：库里版本已经不是这次写入基于的版本，说明别的窗口 / 进程改过库
        if let Some(base) = base_rev {
            if base != rev {
                return Err(format!(
                    "{ERR_STALE}库里数据已被别处修改（库版本 {rev}，本窗口基于 {base}）"
                ));
            }
        }
        // 防覆盖：空快照（多半是没读完库就保存 / 退出）不许把库里的数据清掉
        if looks_like_unloaded(s) && db_has_data(&tx)? {
            return Err("已拒绝写入空数据：库里还有内容（可能是没读完库就保存或退出）。如需清空请用「从备份恢复」".into());
        }
        // 方块是整表替换：不允许把已有的方块清空
        if arr_len(s, "slots") == 0 {
            let slots: i64 = tx
                .query_row("SELECT COUNT(*) FROM slots", [], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            if slots > 0 {
                return Err("已拒绝清空方块：库里还有方块。".into());
            }
        }
    }

    tx.execute("DELETE FROM slots", []).map_err(|e| e.to_string())?;
    if let Some(slots) = s.get("slots").and_then(Value::as_array) {
        for (i, slot) in slots.iter().enumerate() {
            tx.execute(
                "INSERT INTO slots (id, sort, data) VALUES (?1, ?2, ?3)",
                params![str(slot, "id"), i as i64, slot.to_string()],
            )
            .map_err(|e| e.to_string())?;
        }
    }

    if let Some(segs) = s.get("segments").and_then(Value::as_array) {
        let mut seg_stmt = tx
            .prepare(
                "INSERT INTO segments (id, start_ms, end_ms, slot_id, slot_name, item_name, session_id, note, note_at, ai_meta, attachments)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                 ON CONFLICT(id) DO UPDATE SET
                    start_ms = excluded.start_ms, end_ms = excluded.end_ms,
                    slot_id = excluded.slot_id, slot_name = excluded.slot_name,
                    item_name = excluded.item_name, session_id = excluded.session_id,
                    note = excluded.note, note_at = excluded.note_at,
                    ai_meta = excluded.ai_meta,
                    attachments = excluded.attachments",
            )
            .map_err(|e| e.to_string())?;
        for seg in segs {
            let ai = seg.get("aiMeta").filter(|v| !v.is_null()).map(Value::to_string);
            let attachments = seg
                .get("attachments")
                .filter(|v| !v.is_null())
                .map(Value::to_string)
                .unwrap_or_else(|| "[]".to_string());
            seg_stmt
                .execute(params![
                    str(seg, "id"),
                    num(seg, "startMs"),
                    num(seg, "endMs"),
                    str(seg, "slotId"),
                    str(seg, "slotName"),
                    str(seg, "itemName"),
                    str(seg, "sessionId"),
                    str(seg, "note"),
                    seg.get("noteAt").and_then(Value::as_i64),
                    ai,
                    attachments
                ])
                .map_err(|e| e.to_string())?;
        }
    }
    for id in deleted_segment_ids {
        tx.execute("DELETE FROM segments WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
    }

    sync_table(&tx, "tasks", s.get("tasks").and_then(Value::as_array))?;
    sync_table(&tx, "alarms", s.get("alarms").and_then(Value::as_array))?;

    let runtime = json!({
        "active": s.get("active").cloned().unwrap_or(Value::Null),
        "stack": s.get("stack").cloned().unwrap_or_else(|| json!([])),
        "sessionSeq": s.get("sessionSeq").cloned().unwrap_or(json!(0)),
        "focus": s.get("focus").cloned().unwrap_or(Value::Null),
        "focusSessions": s.get("focusSessions").cloned().unwrap_or_else(|| json!([])),
    });
    tx.execute(
        "INSERT INTO runtime_state (id, data) VALUES (1, ?1)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data",
        params![runtime.to_string()],
    )
    .map_err(|e| e.to_string())?;

    tx.execute("UPDATE db_meta SET rev = rev + 1 WHERE id = 1", [])
        .map_err(|e| e.to_string())?;
    let new_rev = rev + 1;
    tx.execute(
        "INSERT INTO save_log (at_ms, rev, window, slots, tasks, segments, alarms, forced)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            now_ms(),
            new_rev,
            window_label,
            arr_len(s, "slots") as i64,
            arr_len(s, "tasks") as i64,
            arr_len(s, "segments") as i64,
            arr_len(s, "alarms") as i64,
            forced as i64
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM save_log WHERE id <= (SELECT MAX(id) - ?1 FROM save_log)",
        params![SAVE_LOG_KEEP],
    )
    .map_err(|e| e.to_string())?;

    tx.commit().map_err(|e| e.to_string())?;
    Ok(new_rev)
}

/// 每次状态变化后调用。Tauri 自动把前端传的 camelCase（`deletedSegmentIds` / `baseRev` / `tzOffsetMin`）
/// 映射到 `deleted_segment_ids` / `base_rev` / `tz_offset_min`。
#[tauri::command]
async fn db_save(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    snapshot: Value,
    deleted_segment_ids: Vec<String>,
    force: Option<bool>,
    base_rev: Option<i64>,
    tz_offset_min: Option<i64>,
) -> Result<i64, String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let mut conn = handle.lock().map_err(|e| e.to_string())?;
    let rev = save_snapshot(
        &mut conn,
        &snapshot,
        &deleted_segment_ids,
        force.unwrap_or(false),
        base_rev,
        window.label(),
    )?;
    db.maybe_backup(&account_id, &conn, tz_offset_min.unwrap_or(0));
    Ok(rev)
}

/// 破坏性操作（恢复备份）之前调用：强制给当前数据留一份备份（含附件）。
/// 失败就报错，前端据此中止恢复 —— 没有退路就不覆盖。
#[tauri::command]
async fn backup_now(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    tz_offset_min: Option<i64>,
) -> Result<i64, String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let conn = handle.lock().map_err(|e| e.to_string())?;
    let stamp = db.make_backup(&account_id, &conn, true, tz_offset_min.unwrap_or(0))?;
    if let Ok(mut errors) = db.last_backup_error.lock() {
        errors.remove(&account_id);
    }
    Ok(stamp)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupInfo {
    file: String,
    created_ms: i64,
    slots: i64,
    tasks: i64,
    segments: i64,
    alarms: i64,
    has_attachments: bool,
}

/// 自动备份列表（新的在前），设置页「数据」里展示
#[tauri::command]
async fn backup_list(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
) -> Result<Vec<BackupInfo>, String> {
    require_caller(&window, &account_id)?;
    let dir = db.backup_dir(&account_id);
    let mut out: Vec<BackupInfo> = Vec::new();
    for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let Some(file) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Some((created_ms, slots, tasks, segments, alarms)) = parse_backup_name(&file) else {
            continue;
        };
        out.push(BackupInfo {
            has_attachments: dir.join(attachment_backup_name(created_ms)).is_dir(),
            file,
            created_ms,
            slots,
            tasks,
            segments,
            alarms,
        });
    }
    out.sort_by(|a, b| b.created_ms.cmp(&a.created_ms));
    Ok(out)
}

/// 读出一份自动备份的快照（前端确认后再写入）。备份带附件留底时把附件文件补回附件目录（只补不删）。
#[tauri::command]
async fn backup_restore(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    file: String,
) -> Result<Value, String> {
    require_caller(&window, &account_id)?;
    if !safe_file_name(&file) {
        return Err("备份文件名不合法".into());
    }
    let (stamp, ..) = parse_backup_name(&file).ok_or_else(|| "这不是自动备份文件".to_string())?;
    let dir = db.backup_dir(&account_id);
    let text = read_backup_text(&dir.join(&file))?;
    let snapshot: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    if !snapshot.is_object() {
        return Err("备份内容不是有效的快照".into());
    }
    let _ = copy_dir(
        &dir.join(attachment_backup_name(stamp)),
        &db.attachment_dir(&account_id),
    );
    Ok(snapshot)
}

/// 数据库文件位置，设置页展示用
#[tauri::command]
fn db_path(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
) -> Result<String, String> {
    require_caller(&window, &account_id)?;
    if !valid_account_id(&account_id) {
        return Err("账号不存在".into());
    }
    Ok(db.path_for(&account_id).to_string_lossy().to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupStatus {
    dir: String,
    count: usize,
    bytes: u64,
    oldest_ms: Option<i64>,
    newest_ms: Option<i64>,
    last_error: Option<String>,
    interval_ms: i64,
    keep_hours: i64,
    keep_days: i64,
    max_bytes: u64,
    /// 按新策略跑一次能删掉多少（老的 10 分钟档）
    prunable_files: usize,
    prunable_bytes: u64,
}

/// 目录里的备份文件（新的在前；同一时间戳的明文和压缩版只算一份，压缩版优先）
fn backup_entries(dir: &Path) -> Vec<(i64, String)> {
    let mut best: HashMap<i64, String> = HashMap::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Some((stamp, ..)) = parse_backup_name(&name) else {
            continue;
        };
        match best.get(&stamp) {
            Some(existing) if existing.ends_with(".json.gz") => {}
            _ if name.ends_with(".json.gz") => {
                best.insert(stamp, name);
            }
            None => {
                best.insert(stamp, name);
            }
            _ => {}
        }
    }
    let mut files: Vec<(i64, String)> = best.into_iter().collect();
    files.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    files
}

fn backup_status_inner(db: &DbRegistry, account_id: &str, tz_offset_min: i64) -> BackupStatus {
    let dir = db.backup_dir(account_id);
    let files = backup_entries(&dir);
    let bytes: u64 = files
        .iter()
        .map(|(stamp, name)| backup_bytes(&dir, name, *stamp))
        .sum();
    let keep = backups_to_keep(
        &files.iter().map(|(stamp, _)| *stamp).collect::<Vec<_>>(),
        now_ms(),
        tz_offset_min,
    );
    let prunable: Vec<&(i64, String)> = files.iter().filter(|(stamp, _)| !keep.contains(stamp)).collect();
    BackupStatus {
        dir: dir.to_string_lossy().to_string(),
        count: files.len(),
        bytes,
        oldest_ms: files.last().map(|(stamp, _)| *stamp),
        newest_ms: files.first().map(|(stamp, _)| *stamp),
        last_error: db
            .last_backup_error
            .lock()
            .ok()
            .and_then(|m| m.get(account_id).cloned()),
        interval_ms: BACKUP_INTERVAL_MS,
        keep_hours: BACKUP_KEEP_HOURS,
        keep_days: BACKUP_KEEP_DAYS,
        max_bytes: BACKUP_MAX_BYTES,
        prunable_files: prunable.len(),
        prunable_bytes: prunable
            .iter()
            .map(|(stamp, name)| backup_bytes(&dir, name, *stamp))
            .sum(),
    }
}

/// 备份现状：份数 / 占用 / 最老最新 / 上次失败原因 / 保留策略
#[tauri::command]
async fn backup_status(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    tz_offset_min: Option<i64>,
) -> Result<BackupStatus, String> {
    require_caller(&window, &account_id)?;
    Ok(backup_status_inner(&db, &account_id, tz_offset_min.unwrap_or(0)))
}

/// 立刻按新策略清理旧备份（只删备份，不动数据库）
#[tauri::command]
async fn backup_prune_now(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    tz_offset_min: Option<i64>,
) -> Result<BackupStatus, String> {
    require_caller(&window, &account_id)?;
    prune_backups(
        &db.backup_dir(&account_id),
        now_ms(),
        tz_offset_min.unwrap_or(0),
    );
    // 顺手把老的明文备份压掉：这一步可能慢几秒，只放在用户主动点击的路径里
    compress_legacy_backups(&db.backup_dir(&account_id));
    Ok(backup_status_inner(&db, &account_id, tz_offset_min.unwrap_or(0)))
}

/* ── 数据目录可配置 ───────────────────────────────────────────── */

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DataDirInfo {
    /// 当前实际使用的数据根目录
    dir: String,
    /// 是否就是默认位置
    is_default: bool,
    default_dir: String,
    /// 锚点文件位置（给「帮助」文案用）
    location_file: String,
    used_bytes: u64,
    /// 该目录所在磁盘剩余空间（拿不到为 None）
    free_bytes: Option<u64>,
}

/// 新的默认数据根：`%APPDATA%\timestack`（可整体迁移到自定义目录）
fn default_data_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .data_dir()
        .map(|d| d.join("timestack"))
        .map_err(|e| e.to_string())
}

/// 旧版默认数据根：`%APPDATA%\dev.zem.timestack`（随应用 identifier）
fn legacy_data_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// 锚点文件：固定放在新的默认数据根里，不随数据目录迁移。
/// 搬家后默认根里只剩它，软件靠它找到当前数据目录。
fn location_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(default_data_root(app)?.join("location.json"))
}

fn read_anchor(dir: &Path) -> Option<PathBuf> {
    let raw = std::fs::read_to_string(dir.join("location.json")).ok()?;
    let v = serde_json::from_str::<Value>(&raw).ok()?;
    match v.get("dataDir").and_then(Value::as_str) {
        Some(s) if !s.trim().is_empty() => Some(PathBuf::from(s.trim())),
        _ => None,
    }
}

fn write_anchor(dir: &Path, target: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let body = json!({ "dataDir": target.to_string_lossy() }).to_string();
    write_atomic(&dir.join("location.json"), body.as_bytes()).map_err(|e| e.to_string())
}

/// 写锚点：只有数据已经完整复制到新目录之后才调
fn write_location(app: &tauri::AppHandle, dir: &Path) -> Result<(), String> {
    write_anchor(&default_data_root(app)?, dir)
}

/// 只认已经存在的可写目录（避免外接盘没插时在别的盘上顺手建一个空目录误当数据目录）
fn dir_usable(dir: &Path) -> bool {
    dir.is_dir() && dir_writable(dir)
}

/// 旧版模板固定在默认根下的 `templates`；现在模板跟着当前数据目录走。
/// 把旧固定目录并进自定义数据目录（同名以自定义目录已有文件为准），成功后移除旧固定目录。
fn move_legacy_fixed_templates(default_root: &Path, custom_root: &Path) -> Result<(), String> {
    let src = default_root.join("templates");
    if !src.exists() || same_path(&src, &custom_root.join("templates")) {
        return Ok(());
    }
    copy_missing_tree(&src, &custom_root.join("templates"))?;
    std::fs::remove_dir_all(&src).map_err(|e| e.to_string())?;
    Ok(())
}

/// 旧版默认位置 `%APPDATA%\dev.zem.timestack` 的数据一次性复制到新默认根：
/// 先拷到同盘临时目录并校验，再逐个改名提交；任何失败都不动旧目录，下次启动可重试。
fn migrate_legacy_default(legacy_root: &Path, default_root: &Path) -> Result<(), String> {
    let legacy_has_data = legacy_root.join("time-stack.db").exists()
        || legacy_root.join("auth.db").exists()
        || dir_nonempty(&legacy_root.join("accounts"));
    if !legacy_has_data {
        return Ok(());
    }
    let marker = default_root.join(MIGRATION_MARKER);
    let staging = default_root.join(MIGRATION_STAGING);
    let interrupted = marker.exists();
    if !interrupted && has_app_data(default_root) {
        // 新位置已经有数据（已迁移过 / 新装应用直接建库）：绝不覆盖
        return Ok(());
    }
    std::fs::create_dir_all(default_root).map_err(|e| e.to_string())?;
    if interrupted {
        // 上次提交到一半中断：新根里的数据都是从旧目录复制来的半成品，清掉重来；
        // 旧目录一直原样保留，是唯一可信来源。
        for name in DB_FILES {
            let p = default_root.join(name);
            if p.exists() {
                let _ = std::fs::remove_file(&p);
            }
        }
        for sub in ["accounts", "attachments", "backups"] {
            let p = default_root.join(sub);
            if p.exists() {
                let _ = std::fs::remove_dir_all(&p);
            }
        }
        let _ = std::fs::remove_file(&marker);
    }
    if staging.exists() {
        std::fs::remove_dir_all(&staging).map_err(|e| e.to_string())?;
    }
    let prep = (|| -> Result<(), String> {
        copy_app_data(legacy_root, &staging)?;
        if !staged_db_ok(&staging) {
            return Err("旧数据库完整性检查未通过".into());
        }
        Ok(())
    })();
    if let Err(e) = prep {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(e);
    }
    // 提交：先写重试标记，再逐个 rename 到新根（临时目录和新根在同一目录下）
    std::fs::write(&marker, b"1").map_err(|e| e.to_string())?;
    let commit = (|| -> Result<(), String> {
        for entry in std::fs::read_dir(&staging).map_err(|e| e.to_string())?.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else { continue };
            let target = default_root.join(&name);
            if name_str == "templates" {
                // 新固定模板目录里已有的文件优先，旧目录只补缺失的
                copy_missing_tree(&path, &target)?;
                continue;
            }
            if target.exists() {
                if target.is_dir() {
                    std::fs::remove_dir_all(&target).map_err(|e| e.to_string())?;
                } else {
                    std::fs::remove_file(&target).map_err(|e| e.to_string())?;
                }
            }
            std::fs::rename(&path, &target).map_err(|e| e.to_string())?;
        }
        std::fs::remove_dir_all(&staging).map_err(|e| e.to_string())?;
        std::fs::remove_file(&marker).map_err(|e| e.to_string())?;
        Ok(())
    })();
    commit
}

/// 启动时决定数据根并完成旧布局兼容：
/// 1. 新锚点（默认根/location.json）→ 自定义目录；
/// 2. 旧锚点（旧默认根/location.json）→ 继续用旧自定义目录，写新锚点并合并旧固定模板；
/// 3. 旧默认数据 → 复制到新默认根（保留旧目录）；失败则继续用旧目录，绝不空库顶替。
fn resolve_and_migrate_data_root(default_root: &Path, legacy_root: &Path) -> Result<PathBuf, String> {
    if same_path(default_root, legacy_root) {
        return Ok(default_root.to_path_buf());
    }
    if let Some(custom) = read_anchor(default_root) {
        if same_path(&custom, default_root) {
            return Ok(default_root.to_path_buf());
        }
        if dir_usable(&custom) {
            return Ok(custom);
        }
        // 新锚点指向的目录暂不可用（外接盘没插等）：不写任何锚点，尽量退回旧位置运行
        if dir_usable(legacy_root) && has_app_data(legacy_root) {
            return Ok(legacy_root.to_path_buf());
        }
        return Ok(default_root.to_path_buf());
    }
    if let Some(custom) = read_anchor(legacy_root) {
        if !same_path(&custom, legacy_root) && !same_path(&custom, default_root) {
            if dir_usable(&custom) {
                if let Err(e) = write_anchor(default_root, &custom) {
                    eprintln!("写新位置文件失败（下次启动会重试，不影响本次使用）：{e}");
                }
                if let Err(e) = move_legacy_fixed_templates(default_root, &custom) {
                    eprintln!("合并旧模板目录失败（不影响使用）：{e}");
                }
                return Ok(custom);
            }
            // 旧自定义目录不可写/未插盘：不改锚点不迁移，按旧版逻辑退回旧默认位置
            if dir_usable(legacy_root) {
                return Ok(legacy_root.to_path_buf());
            }
            return Ok(default_root.to_path_buf());
        }
    }
    match migrate_legacy_default(legacy_root, default_root) {
        Ok(()) => Ok(default_root.to_path_buf()),
        Err(e) => {
            eprintln!("旧数据迁移失败，继续使用旧目录（数据未动）：{e}");
            if dir_usable(legacy_root) {
                Ok(legacy_root.to_path_buf())
            } else {
                Err(format!("旧数据迁移失败：{e}"))
            }
        }
    }
}

/// 当前窗口统一使用的 WebView2 用户数据目录
fn webview_data_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Some(state) = app.try_state::<WebviewDataDir>() {
        if let Ok(p) = state.0.lock() {
            return p.clone();
        }
    }
    app.path()
        .app_local_data_dir()
        .unwrap_or_else(|_| PathBuf::from("webview2"))
}

/// 新版改用数据根下的 WebView2 目录后，清掉旧版留在 `%LOCALAPPDATA%\dev.zem.timestack\EBWebView`
/// 的缓存。只在新目录成功建出主窗后调用；旧目录只是浏览器缓存（登录 token / 引导标记已存 auth.db）。
fn cleanup_legacy_webview_profile(legacy_ebwebview: PathBuf, active_data_dir: PathBuf) {
    let active_eb = active_data_dir.join("EBWebView");
    if same_path(&legacy_ebwebview, &active_eb) || !legacy_ebwebview.exists() {
        return;
    }
    let legacy_parent = legacy_ebwebview.parent().map(|p| p.to_path_buf());
    std::thread::spawn(move || {
        if let Err(e) = std::fs::remove_dir_all(&legacy_ebwebview) {
            eprintln!("清理旧 WebView2 缓存失败（不影响使用）：{e}");
            return;
        }
        if let Some(parent) = legacy_parent {
            // 父目录空了就顺手删掉；里面还有别的东西则不动
            let _ = std::fs::remove_dir(&parent);
        }
    });
}

/// Windows 路径大小写不敏感：统一规范成小写反斜杠串再比较。
/// canonicalize 在 Windows 上会加 `\\?\` 前缀，去掉后两边的写法才可比。
fn norm_path(p: &Path) -> String {
    let p = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let s = p.to_string_lossy().replace('/', "\\");
    let s = s.strip_prefix("\\\\?\\").unwrap_or(&s);
    s.trim_end_matches('\\').to_lowercase()
}

fn same_path(a: &Path, b: &Path) -> bool {
    norm_path(a) == norm_path(b)
}

/// 目录能建、能写：启动时用它判断自定义位置是否还可用
fn dir_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".timestack-write-test");
    let ok = std::fs::write(&probe, b"ok").is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

/// 目录所在磁盘的剩余字节；拿不到返回 None（非 Windows 或路径不存在）
#[cfg(windows)]
fn free_bytes(path: &Path) -> Option<u64> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let mut wide: Vec<u16> = OsStr::new(path).encode_wide().collect();
    wide.push(0);
    let mut free: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free as *mut u64 as *mut _,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(free)
}

#[cfg(not(windows))]
fn free_bytes(_path: &Path) -> Option<u64> {
    None
}

/// 字节 → 「1.2 GB」这种给报错文案用的大小
fn human_size(bytes: u64) -> String {
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.1} GB", b / GB)
    } else {
        format!("{:.0} MB", b / MB)
    }
}

fn data_dir_info_inner(app: &tauri::AppHandle, root: &Path) -> DataDirInfo {
    let default_dir = default_data_root(app).unwrap_or_else(|_| root.to_path_buf());
    DataDirInfo {
        dir: root.to_string_lossy().to_string(),
        is_default: same_path(root, &default_dir),
        default_dir: default_dir.to_string_lossy().to_string(),
        location_file: location_file(app)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
        used_bytes: app_data_bytes(root),
        free_bytes: free_bytes(root),
    }
}

/// 当前数据目录、默认目录、占用大小
#[tauri::command]
fn data_dir_info(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
) -> Result<DataDirInfo, String> {
    require_owner_window(&window)?;
    Ok(data_dir_info_inner(&app, &db.dir))
}

/// 把整个数据目录复制到 target，成功后写锚点并让前端重启。
/// 任何一步失败都不写锚点，旧目录原封不动（旧文件也不删，按用户选择「复制并保留」）。
#[tauri::command]
fn data_dir_move(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    auth: State<'_, Arc<Auth>>,
    target: String,
) -> Result<DataDirInfo, String> {
    require_owner_window(&window)?;
    let raw = target.trim();
    if raw.is_empty() {
        return Err("请填写目标目录".into());
    }
    let target = PathBuf::from(raw);
    if !target.is_absolute() {
        return Err("请填写完整路径，例如 D:\\TimeStackData".into());
    }
    let current = db.dir.clone();
    let target_n = norm_path(&target);
    let current_n = norm_path(&current);
    if target_n == current_n {
        return Err("目标目录就是当前数据目录".into());
    }
    if target_n.starts_with(&format!("{current_n}\\")) || current_n.starts_with(&format!("{target_n}\\")) {
        return Err("目标目录不能是当前数据目录的上级或下级".into());
    }
    if target.join("time-stack.db").exists()
        || target.join("auth.db").exists()
        || dir_nonempty(&target.join("accounts"))
    {
        return Err("目标目录里已经有一个 TimeStack 数据库，请换一个空目录".into());
    }
    // 可写性：建目录 + 写一个探针文件
    std::fs::create_dir_all(&target).map_err(|e| format!("目标目录不可用：{e}"))?;
    let probe = target.join(".timestack-write-test");
    std::fs::write(&probe, b"ok").map_err(|e| format!("目标目录不可写：{e}"))?;
    let _ = std::fs::remove_file(&probe);
    // 余量检查：放不下就别开始复制，免得拷到一半没空间（WebView2 缓存不复制）
    let needed = app_data_bytes(&current);
    if let Some(free) = free_bytes(&target) {
        if free < needed + 32 * 1024 * 1024 {
            return Err(format!(
                "目标磁盘剩余 {}，放不下（数据约 {}，还要留 32MB 余量）",
                human_size(free),
                human_size(needed)
            ));
        }
    }

    // 先封锁写入，再把 WAL 落盘、断连接：之后开始的保存一律拒绝
    *db.switching.lock().map_err(|e| e.to_string())? = true;
    if let Err(e) = auth
        .checkpoint()
        .and_then(|_| db.checkpoint_and_close_all())
    {
        *db.switching.lock().map_err(|e| e.to_string())? = false;
        return Err(format!("{e}（旧数据未受影响）"));
    }

    // 复制应用数据（含 templates）；WebView2 缓存不复制，重启后在新位置重建
    if let Err(e) = copy_app_data(&current, &target) {
        // 复制失败：解除封锁，旧目录继续可用，半成品留在新目录里由用户自己清
        *db.switching.lock().map_err(|e| e.to_string())? = false;
        return Err(format!("{e}（旧数据未受影响）"));
    }

    if let Err(e) = write_location(&app, &target) {
        *db.switching.lock().map_err(|e| e.to_string())? = false;
        return Err(format!("写位置文件失败：{e}（旧数据未受影响）"));
    }
    Ok(data_dir_info_inner(&app, &target))
}

/// 改回默认目录：把当前数据复制回默认位置（默认目录里的旧库挪成 .old-<时间戳> 保留），再删锚点。
#[tauri::command]
fn data_dir_reset(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    auth: State<'_, Arc<Auth>>,
) -> Result<DataDirInfo, String> {
    require_owner_window(&window)?;
    let current = db.dir.clone();
    let default_dir = default_data_root(&app)?;
    if same_path(&current, &default_dir) {
        return Ok(data_dir_info_inner(&app, &current));
    }
    std::fs::create_dir_all(&default_dir).map_err(|e| e.to_string())?;
    let needed = app_data_bytes(&current);
    if let Some(free) = free_bytes(&default_dir) {
        if free < needed + 32 * 1024 * 1024 {
            return Err(format!(
                "默认位置所在磁盘剩余 {}，放不下当前数据（约 {}）",
                human_size(free),
                human_size(needed)
            ));
        }
    }

    // 先封锁写入，再落盘断连接：之后开始的保存一律拒绝
    *db.switching.lock().map_err(|e| e.to_string())? = true;
    if let Err(e) = auth
        .checkpoint()
        .and_then(|_| db.checkpoint_and_close_all())
    {
        *db.switching.lock().map_err(|e| e.to_string())? = false;
        return Err(format!("{e}（旧数据未受影响）"));
    }

    // 默认目录可能还留着搬家前的旧库：挪开保留，绝不直接覆盖
    let stamp = now_ms();
    let shelve = || -> Result<(), String> {
        for name in DB_FILES {
            let p = default_dir.join(name);
            if p.exists() {
                std::fs::rename(&p, default_dir.join(format!("{name}.old-{stamp}")))
                    .map_err(|e| format!("挪开旧文件 {name} 失败：{e}"))?;
            }
        }
        // 复制应用数据（含 templates）；WebView2 缓存不复制，重启后重建
        copy_app_data(&current, &default_dir)?;
        Ok(())
    };
    if let Err(e) = shelve() {
        *db.switching.lock().map_err(|e| e.to_string())? = false;
        return Err(format!("{e}（旧数据未受影响）"));
    }

    let file = match location_file(&app) {
        Ok(f) => f,
        Err(e) => {
            *db.switching.lock().map_err(|e| e.to_string())? = false;
            return Err(format!("{e}（数据已复制，但位置文件没删成）"));
        }
    };
    if file.exists() {
        if let Err(e) = std::fs::remove_file(&file) {
            *db.switching.lock().map_err(|e| e.to_string())? = false;
            return Err(format!("删位置文件失败：{e}（数据已复制，但还没切回默认位置）"));
        }
    }
    Ok(data_dir_info_inner(&app, &default_dir))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DiskRecommendation {
    /// 盘符根，例如 `D:\`
    root: String,
    free_bytes: u64,
    total_bytes: u64,
    /// 建议放数据的目录，例如 `D:\TimeStackData`
    suggested_dir: String,
    /// 这个盘就是当前数据所在的盘
    current: bool,
}

#[cfg(windows)]
fn fixed_disks() -> Vec<(String, u64, u64)> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives,
    };
    // DRIVE_FIXED 在 Win32 里就是 3（GetDriveTypeW 的返回值），这里直接写常量省一个 feature
    const DRIVE_FIXED: u32 = 3;
    let mask = unsafe { GetLogicalDrives() };
    let mut out = Vec::new();
    for i in 0..26u32 {
        if mask & (1 << i) == 0 {
            continue;
        }
        let root = format!("{}:\\", (b'A' + i as u8) as char);
        let mut wide: Vec<u16> = OsStr::new(&root).encode_wide().collect();
        wide.push(0);
        // 只推荐固定磁盘：U 盘/光驱拔了就没了，把数据搬过去等于给自己挖坑
        if unsafe { GetDriveTypeW(wide.as_ptr()) } != DRIVE_FIXED {
            continue;
        }
        let (mut free, mut total): (u64, u64) = (0, 0);
        let ok = unsafe {
            GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut free as *mut u64 as *mut _,
                &mut total as *mut u64 as *mut _,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            continue;
        }
        out.push((root, free, total));
    }
    out
}

#[cfg(not(windows))]
fn fixed_disks() -> Vec<(String, u64, u64)> {
    Vec::new()
}

/// 换目录时的磁盘推荐：按剩余空间从大到小列出本机固定磁盘，
/// 并给一个 `<盘符>:\TimeStackData` 的建议目录，省得用户自己猜哪里放得下。
#[tauri::command]
async fn disk_recommendations(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
) -> Result<Vec<DiskRecommendation>, String> {
    require_owner_window(&window)?;
    let current = db.dir.to_string_lossy().to_uppercase();
    // 小于 256MB 的盘不参与推荐：连一份数据目录都放不利索
    let min_free = 256u64 * 1024 * 1024;
    let mut list: Vec<DiskRecommendation> = fixed_disks()
        .into_iter()
        .filter(|(_, free, _)| *free >= min_free)
        .map(|(root, free, total)| DiskRecommendation {
            current: current.starts_with(&root.to_uppercase()),
            suggested_dir: Path::new(&root)
                .join("TimeStackData")
                .to_string_lossy()
                .to_string(),
            root,
            free_bytes: free,
            total_bytes: total,
        })
        .collect();
    list.sort_by(|a, b| b.free_bytes.cmp(&a.free_bytes));
    list.truncate(6);
    Ok(list)
}

/// 原生「选择文件夹」对话框（Windows）。
/// 走 shell32 的 SHBrowseForFolderW + BIF_NEWDIALOGSTYLE：系统自己的文件夹选择器，
/// 有新建文件夹、可拖动缩放。放在独立线程里做，避免阻塞运行时线程和主线程。
#[cfg(windows)]
fn pick_folder_blocking() -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
    };
    use windows_sys::Win32::UI::Shell::{
        SHBrowseForFolderW, SHGetPathFromIDListW, BIF_EDITBOX, BIF_NEWDIALOGSTYLE,
        BIF_RETURNONLYFSDIRS, BROWSEINFOW,
    };
    unsafe {
        let hr = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let title: Vec<u16> = std::ffi::OsStr::new("选择 TimeStack 数据目录")
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut bi: BROWSEINFOW = std::mem::zeroed();
        // 系统要求这个缓冲区至少 MAX_PATH（文档里没写可以为空，宁可按规矩给）
        let mut display = [0u16; 260];
        bi.pszDisplayName = display.as_mut_ptr();
        bi.lpszTitle = title.as_ptr();
        bi.ulFlags = BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE | BIF_EDITBOX;
        let pidl = SHBrowseForFolderW(&bi);
        let picked = if pidl.is_null() {
            None
        } else {
            let mut buf = [0u16; 520];
            let ok = SHGetPathFromIDListW(pidl, buf.as_mut_ptr()) != 0;
            CoTaskMemFree(pidl as *mut _);
            if ok {
                let end = buf.iter().position(|c| *c == 0).unwrap_or(0);
                Some(String::from_utf16_lossy(&buf[..end]))
            } else {
                None
            }
        };
        // S_OK / S_FALSE 都是我们初始化的；失败（比如已是别的套间模型）就别乱 Uninitialize
        if hr >= 0 {
            CoUninitialize();
        }
        picked
    }
}

#[cfg(not(windows))]
fn pick_folder_blocking() -> Option<String> {
    None
}

/// 原生目录选择器：用户点「选择目录…」时弹出系统对话框。
/// 手填输入框仍然保留——想直接粘路径的用户不必点。
#[tauri::command]
async fn pick_data_dir(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    require_owner_window(&window)?;
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    std::thread::spawn(move || {
        let _ = tx.blocking_send(pick_folder_blocking());
    });
    Ok(rx.recv().await.flatten())
}

/// 在资源管理器里打开数据目录（which = "backups" / "attachments" / "templates" 时打开对应子目录）
#[tauri::command]
fn open_data_dir(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    which: Option<String>,
) -> Result<(), String> {
    require_owner_window(&window)?;
    let dir = match which.as_deref() {
        Some("backups") => db.dir.join("backups"),
        Some("attachments") => db.dir.join("attachments"),
        Some("templates") => templates_dir(&db),
        _ => db.dir.clone(),
    };
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    let mut cmd = std::process::Command::new("explorer");
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(&dir).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// 切换数据目录后重启应用，让新锚点生效
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    app.restart();
}

/// 模板目录：当前数据目录下的 `templates`（默认 `%APPDATA%\timestack\templates`），
/// 随数据目录一起迁移；所有账号共用。
/// 默认模板（工作日 / 休息日 / 学习模式）会在首次运行时由前端写进来，用户可以直接改、删，
/// 删掉后在设置里点「恢复默认模板」重新生成。
fn templates_dir(db: &DbRegistry) -> PathBuf {
    db.dir.join("templates")
}

/// 模板目录里的格式说明：第一次访问模板目录时自动写一份，免得用户猜字段
const TEMPLATE_README: &str = r#"# TimeStack 模板目录

这个文件夹位于当前数据目录下（默认 `%APPDATA%\timestack\templates`），会随数据目录整体迁移。
默认模板（工作日.json / 休息日.json / 学习模式.json）就在这个文件夹里，可以直接改、删。
把模板 `.json` 文件复制进来，回到 TimeStack 的「设置 → 通用 → 模板」点「刷新」
（或重启应用）就会出现在模板列表里，并自动启用（顶栏「模板…」可直接切换）。
删掉默认模板后，可在「设置 → 通用 → 模板」点「恢复默认模板」重新生成。

一个文件放一个模板，`name` 必填（不会用文件名代替）。格式：

```json
{
  "name": "备考周",
  "slots": [
    { "name": "课程学习", "items": ["看课", "跟练"], "color": "钢青", "major": true },
    { "name": "作业练习", "items": "做题\n实验报告" },
    "运动健康"
  ]
}
```

字段说明：
- `name`：模板名（必填，不能省略）
- `slots`：方块列表，每项可以是方块名字符串，或对象：
  - `name`：方块名（必填）
  - `items`：子项，字符串数组或按换行分隔的字符串；省略时用方块名作为唯一子项
  - `color`：调色板名字（钢青 / 冷杉绿 / 琥珀黄 / 陶土红 / 靛紫灰 / 铜橙 / 暖石灰 / 海盐青 / 苔藓绿）或 `#rrggbb`；省略按顺序取色
  - `major`：`true` 表示大格方块（等同 `size: "large"`）
  - `size`：`normal` / `wide`（2×1）/ `tall`（1×2）/ `large`（2×2），可选
  - `spread`：`none` / `h` / `v`（子项拆成横排 / 竖排小方块），可选
- 未知字段会被忽略，可以加自己的备注字段
"#;

/// 模板文件名清洗：只留文件名本身，去掉路径分隔符与 Windows 非法字符，统一以 .json 结尾
fn safe_template_file_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let base = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed).trim();
    let lower = base.to_ascii_lowercase();
    let stem = if lower.ends_with(".json") {
        &base[..base.len() - 5]
    } else {
        base
    };
    let mut out = String::new();
    for ch in stem.trim().chars() {
        if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let out = out.trim().trim_matches('.').trim();
    if out.is_empty() {
        return None;
    }
    Some(format!("{out}.json"))
}

#[derive(serde::Serialize, serde::Deserialize)]
struct TemplateFile {
    file: String,
    content: String,
}

/// 列出模板目录里的 .json 模板文件（附带一个 README.md 说明格式；目录不存在会自动建）
#[tauri::command]
fn templates_list(db: State<'_, DbRegistry>) -> Result<Vec<TemplateFile>, String> {
    let dir = templates_dir(&db);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let readme = dir.join("README.md");
    if !readme.exists() {
        let _ = std::fs::write(&readme, TEMPLATE_README);
    }
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !name.to_ascii_lowercase().ends_with(".json") {
            continue;
        }
        if let Ok(content) = std::fs::read_to_string(&path) {
            out.push(TemplateFile { file: name, content });
        }
    }
    out.sort_by(|a, b| a.file.cmp(&b.file));
    Ok(out)
}

/// 把一个外部模板写进模板目录（导入模板文件 / 覆盖同名文件用）
#[tauri::command]
fn template_save_file(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    file_name: String,
    content: String,
) -> Result<String, String> {
    require_owner_window(&window)?;
    let name = safe_template_file_name(&file_name).ok_or_else(|| "模板文件名无效".to_string())?;
    let dir = templates_dir(&db);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    write_atomic(&dir.join(&name), content.as_bytes()).map_err(|e| e.to_string())?;
    Ok(name)
}

/// 删除模板目录里的一个模板文件
#[tauri::command]
fn template_delete_file(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    file_name: String,
) -> Result<(), String> {
    require_owner_window(&window)?;
    let base = file_name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    if base.is_empty() || !base.to_ascii_lowercase().ends_with(".json") {
        return Err("模板文件名无效".into());
    }
    let path = templates_dir(&db).join(base);
    if path.exists() {
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 首次运行把默认模板（工作日 / 休息日 / 学习模式）写进模板目录；之后不再自动补回，
/// 用户删掉的默认模板保持删除状态。`overwrite = true` 是设置页的「恢复默认模板」：
/// 重新生成并覆盖同名默认模板文件（其它自建模板不动）。返回实际写入的文件名。
#[tauri::command]
fn templates_seed_defaults(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    files: Vec<TemplateFile>,
    overwrite: bool,
) -> Result<Vec<String>, String> {
    if overwrite {
        require_owner_window(&window)?;
    }
    let dir = templates_dir(&db);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let marker = dir.join(".defaults-seeded");
    let first = !marker.exists();
    // 已经播种过且不是「恢复默认」：什么都不做，尊重用户的删除
    if !first && !overwrite {
        return Ok(Vec::new());
    }
    let mut written = Vec::new();
    for f in files {
        let Some(name) = safe_template_file_name(&f.file) else {
            continue;
        };
        let path = dir.join(&name);
        // 首次播种不覆盖用户已经放好的同名文件；「恢复默认」才覆盖
        if !overwrite && path.exists() {
            continue;
        }
        write_atomic(&path, f.content.as_bytes()).map_err(|e| e.to_string())?;
        written.push(name);
    }
    if first {
        let _ = std::fs::write(&marker, b"1");
    }
    Ok(written)
}


/// 自上次键鼠输入以来的毫秒数；非 Windows 返回 None，前端自动禁用离座检测。
/// 睡眠/锁屏时间也计入——回来后照样会问，符合「离开」的直觉。
#[cfg(windows)]
fn get_idle_ms() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    unsafe {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if GetLastInputInfo(&mut info) != 0 {
            Some(GetTickCount().wrapping_sub(info.dwTime) as u64)
        } else {
            None
        }
    }
}

#[cfg(not(windows))]
fn get_idle_ms() -> Option<u64> {
    None
}

#[tauri::command]
fn idle_ms() -> Option<u64> {
    get_idle_ms()
}

/// 屏幕是否锁着：输入桌面切到 Winlogon 之后，普通进程打不开它。
/// 锁屏期间键鼠空闲可能还在涨，也可能被锁屏界面上的鼠标移动清零，所以离座检测把锁屏直接当成离开。
#[cfg(windows)]
fn is_session_locked() -> bool {
    use windows_sys::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop, DESKTOP_READOBJECTS};
    unsafe {
        let desk = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
        if desk.is_null() {
            return true;
        }
        CloseDesktop(desk);
        false
    }
}

#[cfg(not(windows))]
fn is_session_locked() -> bool {
    false
}

/// 锁屏信号：锁屏即视为离座，解锁即归来；非 Windows 恒为 false
#[tauri::command]
fn session_locked() -> bool {
    is_session_locked()
}

/// 提醒铃声兜底：WebView 在后台或无用户手势时 WebAudio 可能被静音，
/// 直接让 Windows 播放三声系统提示音，保证切到别的程序时也听得到。
#[tauri::command]
fn alarm_sound() {
    #[cfg(windows)]
    std::thread::spawn(|| {
        use windows_sys::Win32::System::Diagnostics::Debug::MessageBeep;
        use windows_sys::Win32::UI::WindowsAndMessaging::MB_ICONEXCLAMATION;
        for _ in 0..3 {
            unsafe {
                let _ = MessageBeep(MB_ICONEXCLAMATION);
            }
            std::thread::sleep(std::time::Duration::from_millis(240));
        }
    });
}

/// 迷你条拖动：前端 mousedown 时直接调用系统窗口拖动。
/// 不走 data-tauri-drag-region（子元素会盖住属性导致拖不动），也不依赖前端权限。
#[tauri::command]
fn start_window_drag(window: tauri::WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

/// 退出流程：托盘「退出」先让每个有数据的窗口把改动写完，再真正退出。
/// 正常情况下回执只要几十毫秒；5 秒还没回执就强退（库是事务写的，强退不会写坏，
/// 只是最后那一笔可能没落盘）。等太久会让用户以为程序卡死了。
const QUIT_WAIT_MS: u64 = 5_000;
#[derive(Default)]
struct QuitState {
    requested: bool,
    expected: usize,
    /// 已回执的窗口标签：按窗口去重，同一窗口重复回执不会让退出提前
    acked: HashSet<String>,
}

#[tauri::command]
fn request_quit(app: tauri::AppHandle, state: State<'_, Mutex<QuitState>>) -> Result<(), String> {
    // 只有主窗和家人账号窗有数据要存；迷你条不参与
    let expected = app
        .webview_windows()
        .keys()
        .filter(|l| l.as_str() == "main" || l.starts_with("acct-"))
        .count();
    {
        let mut s = state.lock().map_err(|e| e.to_string())?;
        if s.requested {
            // 第二次点「退出」：第一次的等待没生效（窗口卡死 / 回执丢失），不再等，直接退
            drop(s);
            app.exit(0);
            return Ok(());
        }
        s.requested = true;
        s.expected = expected;
        s.acked.clear();
    }
    let _ = app.emit("ts-quit-requested", ());
    let handle = app.clone();
    std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(QUIT_WAIT_MS);
        loop {
            {
                let st = handle.state::<Mutex<QuitState>>();
                let s = st.lock().unwrap_or_else(|e| e.into_inner());
                if s.acked.len() >= s.expected {
                    break;
                }
            }
            if std::time::Instant::now() >= deadline {
                eprintln!("退出等待超时（{QUIT_WAIT_MS}ms）：还有窗口没回执，直接退出");
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
        handle.exit(0);
    });
    Ok(())
}

#[tauri::command]
fn quit_ack(window: tauri::WebviewWindow, state: State<'_, Mutex<QuitState>>) -> Result<(), String> {
    let mut s = state.lock().map_err(|e| e.to_string())?;
    s.acked.insert(window.label().to_string());
    Ok(())
}

fn toggle_main_window(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
        } else {
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

/// 快速切换面板：置顶无边框小窗，复用同一份前端，用 label=switch 渲染。
/// show_now=false 用于预热：先把 webview 建好但藏着，第一次按热键就不用等初始化。
fn ensure_switch(app: &tauri::AppHandle, show_now: bool) -> tauri::Result<tauri::WebviewWindow> {
    if let Some(w) = app.get_webview_window("switch") {
        return Ok(w);
    }
    // 默认放在屏幕上方偏中：像命令面板，视线不用来回跑
    let (mut x, mut y) = (320.0, 200.0);
    if let Ok(Some(m)) = app.primary_monitor() {
        let scale = m.scale_factor();
        let size = m.size();
        x = ((size.width as f64 / scale - 460.0) / 2.0).max(0.0);
        y = (size.height as f64 / scale * 0.22).max(0.0);
    }
    WebviewWindowBuilder::new(app, "switch", WebviewUrl::App("index.html".into()))
        .title("快速切换")
        .theme(Some(tauri::Theme::Dark))
        .inner_size(460.0, 420.0)
        .position(x, y)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(show_now)
        .focused(show_now)
        .disable_drag_drop_handler()
        .data_directory(webview_data_dir(app))
        .build()
}

#[tauri::command]
async fn toggle_switch(app: tauri::AppHandle) -> Result<bool, String> {
    if let Some(w) = app.get_webview_window("switch") {
        if w.is_visible().map_err(|e| e.to_string())? {
            w.hide().map_err(|e| e.to_string())?;
            Ok(false)
        } else {
            w.show().map_err(|e| e.to_string())?;
            w.set_focus().map_err(|e| e.to_string())?;
            Ok(true)
        }
    } else {
        ensure_switch(&app, true).map_err(|e| e.to_string())?;
        Ok(true)
    }
}

/// 预热面板：主窗加载完后调用，把 webview 悄悄建好（不显示、不抢焦点），
/// 这样第一次按热键是「显示一个已经存在的窗口」而不是「现建一个 WebView2」。
#[tauri::command]
async fn warm_switch(app: tauri::AppHandle) -> Result<(), String> {
    if app.get_webview_window("switch").is_none() {
        let w = ensure_switch(&app, false).map_err(|e| e.to_string())?;
        let _ = w.hide();
    }
    Ok(())
}

/// 面板里选完动作就收起（和 Spotlight 一样，选完不留在屏幕上）
#[tauri::command]
fn hide_switch(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("switch") {
        let _ = w.hide();
    }
    Ok(())
}

/// 迷你条窗口：无边框置顶小窗，复用同一份前端，用 ?view=mini 渲染迷你条
fn ensure_mini(app: &tauri::AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    if let Some(w) = app.get_webview_window("mini") {
        return Ok(w);
    }
    // 默认放在主屏右上角
    let (mut x, y) = (40.0, 40.0);
    if let Ok(Some(m)) = app.primary_monitor() {
        let size = m.size();
        x = ((size.width as f64) - 300.0).max(0.0);
    }
    WebviewWindowBuilder::new(app, "mini", WebviewUrl::App("index.html".into()))
        .title("TimeStack")
        .theme(Some(tauri::Theme::Dark))
        .inner_size(280.0, 48.0)
        .position(x, y)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .disable_drag_drop_handler()
        .data_directory(webview_data_dir(app))
        .build()
}

/// 注：必须是 async —— Windows 上同步命令在主线程内创建新窗口会死锁（build 等主线程泵消息、
/// 主线程等命令返回）；async 让命令跑在运行时线程，主线程空闲可完成窗口创建
#[tauri::command]
async fn toggle_mini(app: tauri::AppHandle) -> Result<bool, String> {
    if let Some(w) = app.get_webview_window("mini") {
        if w.is_visible().map_err(|e| e.to_string())? {
            w.hide().map_err(|e| e.to_string())?;
            Ok(false)
        } else {
            w.show().map_err(|e| e.to_string())?;
            Ok(true)
        }
    } else {
        ensure_mini(&app).map_err(|e| e.to_string())?;
        Ok(true)
    }
}

/// 迷你条里的「打开主窗口」
#[tauri::command]
fn show_main(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        w.show().map_err(|e| e.to_string())?;
        w.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 手机外屏：启动某个账号的局域网 HTTP+WS 服务，返回外屏地址
#[tauri::command]
fn companion_start(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    auth: State<'_, Arc<Auth>>,
    registry: State<'_, CompanionRegistry>,
    account_id: String,
    port: u16,
) -> Result<String, String> {
    require_caller(&window, &account_id)?;
    let label = window_label_for(&account_id);
    let url = companion::start(app, auth.inner().clone(), &registry, &account_id, &label, port)?;
    // 端口被占时会顺延：把家人账号的实际端口写回 auth.db，配对链接才不会指向旧端口
    if account_id != "owner" {
        if let Some(actual) = url.rsplit(':').next().and_then(|s| s.parse::<u16>().ok()) {
            let _ = auth.set_companion_port(&account_id, actual);
        }
    }
    Ok(url)
}

#[tauri::command]
fn companion_stop(
    window: tauri::WebviewWindow,
    registry: State<'_, CompanionRegistry>,
    account_id: String,
) -> Result<(), String> {
    require_caller(&window, &account_id)?;
    companion::stop(&registry, &account_id);
    Ok(())
}

/// 手机外屏：保存最新状态并推给该账号已连接的手机
#[tauri::command]
fn companion_state(
    window: tauri::WebviewWindow,
    registry: State<'_, CompanionRegistry>,
    account_id: String,
    payload: String,
) -> Result<(), String> {
    require_caller(&window, &account_id)?;
    companion::broadcast(&registry, &account_id, payload)
}

/// 手机端「统计」页签的程序使用快照：低频辅助通道，不占主状态槽
#[tauri::command]
fn companion_appusage(
    window: tauri::WebviewWindow,
    registry: State<'_, CompanionRegistry>,
    account_id: String,
    payload: String,
) -> Result<(), String> {
    require_caller(&window, &account_id)?;
    companion::broadcast_aux(&registry, &account_id, payload)
}

/// 到点提醒横幅：一次性推送，不覆盖手机主状态，也不留到下次连接
#[tauri::command]
fn companion_remind(
    window: tauri::WebviewWindow,
    registry: State<'_, CompanionRegistry>,
    account_id: String,
    payload: String,
) -> Result<(), String> {
    require_caller(&window, &account_id)?;
    companion::broadcast_once(&registry, &account_id, payload)
}

/// Jira Cloud 只读导入：拉「分配给我的」未完成工单。token 只在本次请求内使用，不落盘。
#[derive(serde::Deserialize)]
pub struct JiraConfig {
    pub base: String,
    pub email: String,
    pub token: String,
}

#[derive(serde::Serialize)]
pub struct JiraIssue {
    pub key: String,
    pub summary: String,
    pub estimate_min: Option<u64>,
    pub url: String,
}

/// 简易 base64（Basic auth 用，邮箱与 token 都是 ASCII）
fn b64(data: &str) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let b = data.as_bytes();
    let mut out = String::new();
    for chunk in b.chunks(3) {
        let n = ((chunk[0] as u32) << 16)
            | ((*chunk.get(1).unwrap_or(&0) as u32) << 8)
            | (*chunk.get(2).unwrap_or(&0) as u32);
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

fn first_error_line(s: &str) -> String {
    s.lines().next().unwrap_or("").chars().take(200).collect()
}

/// 阻塞式拉取放到线程池，避免网络慢时卡住 Tauri 主线程。
#[tauri::command]
async fn jira_sync(
    window: tauri::WebviewWindow,
    account_id: String,
    cfg: JiraConfig,
) -> Result<Vec<JiraIssue>, String> {
    require_caller(&window, &account_id)?;
    tauri::async_runtime::spawn_blocking(move || jira_fetch(&cfg))
        .await
        .map_err(|e| format!("Jira 同步线程失败：{}", e))?
}

fn jira_fetch(cfg: &JiraConfig) -> Result<Vec<JiraIssue>, String> {
    let base = cfg.base.trim().trim_end_matches('/').to_string();
    if base.is_empty() || cfg.email.trim().is_empty() || cfg.token.trim().is_empty() {
        return Err("Jira 地址、邮箱和 API token 都要填".into());
    }
    let auth = format!("Basic {}", b64(&format!("{}:{}", cfg.email.trim(), cfg.token.trim())));
    let jql = "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC";
    let parse = |body: &str| -> Result<Vec<JiraIssue>, String> {
        let v: serde_json::Value =
            serde_json::from_str(body).map_err(|e| format!("Jira 返回的不是 JSON：{}", e))?;
        let issues = v
            .get("issues")
            .and_then(|x| x.as_array())
            .ok_or_else(|| "Jira 返回里没有 issues 字段".to_string())?;
        Ok(issues
            .iter()
            .filter_map(|i| {
                let key = i.get("key")?.as_str()?.to_string();
                let fields = i.get("fields")?;
                let summary = fields.get("summary")?.as_str()?.to_string();
                let estimate_min = fields
                    .get("timeoriginalestimate")
                    .and_then(|x| x.as_u64())
                    .map(|s| s / 60);
                let url = format!("{}/browse/{}", base, key);
                Some(JiraIssue { key, summary, estimate_min, url })
            })
            .collect())
    };
    // 2025 起旧 GET search 在各租户陆续下线：先打新端点，404/410 再回退旧端点
    let body = serde_json::json!({
        "jql": jql,
        "fields": ["summary", "timeoriginalestimate"],
        "maxResults": 25,
    });
    match ureq::post(&format!("{}/rest/api/3/search/jql", base))
        .set("Authorization", &auth)
        .set("Content-Type", "application/json")
        .timeout(std::time::Duration::from_secs(20))
        .send_json(body)
    {
        Ok(r) => {
            let text = r.into_string().map_err(|e| e.to_string())?;
            return parse(&text);
        }
        Err(ureq::Error::Status(code, r)) => {
            let text = r.into_string().unwrap_or_default();
            if code == 404 || code == 410 {
                let legacy = format!(
                    "{}/rest/api/3/search?jql={}&maxResults=25&fields=summary,timeoriginalestimate",
                    base,
                    jql.replace(' ', "%20")
                );
                match ureq::get(&legacy).set("Authorization", &auth).timeout(std::time::Duration::from_secs(20)).call() {
                    Ok(r2) => {
                        let t2 = r2.into_string().map_err(|e| e.to_string())?;
                        return parse(&t2);
                    }
                    Err(ureq::Error::Status(code2, r2)) => {
                        let t2 = r2.into_string().unwrap_or_default();
                        return Err(format!("Jira 返回 {}：{}", code2, first_error_line(&t2)));
                    }
                    Err(e2) => return Err(format!("Jira 请求失败：{}", e2)),
                }
            }
            return Err(format!("Jira 返回 {}：{}", code, first_error_line(&text)));
        }
        Err(e) => return Err(format!("Jira 请求失败：{}", e)),
    }
}

/// 某个账号当前连着的手机数量与 IP（设置页「家庭账号」显示在线状态）
#[tauri::command]
fn companion_clients(
    window: tauri::WebviewWindow,
    registry: State<'_, CompanionRegistry>,
    account_id: String,
) -> Result<serde_json::Value, String> {
    require_owner_window(&window)?;
    let peers = companion::clients_peers(&registry, &account_id);
    Ok(serde_json::json!({ "count": peers.len(), "peers": peers }))
}

/// 当前窗口所属账号的手机连接快照（设置页打开时拉一次）
#[tauri::command]
fn companion_peers(
    window: tauri::WebviewWindow,
    registry: State<'_, CompanionRegistry>,
) -> Result<serde_json::Value, String> {
    let account_id = caller_account(&window);
    let peers = companion::clients_peers(&registry, &account_id);
    Ok(serde_json::json!({ "count": peers.len(), "peers": peers }))
}

/* ------------------------------------------------------------------ */
/* 账号与配对                                                          */
/* ------------------------------------------------------------------ */

fn require_owner(auth: &Auth, token: &str) -> Result<Account, String> {
    let account = auth
        .session_account(token)?
        .ok_or_else(|| "登录已失效，请重新登录".to_string())?;
    if !account.is_owner {
        return Err("只有主人账号可以管理家庭账号".into());
    }
    Ok(account)
}

/// 当前窗口属于哪个账号：main/mini 是主人，acct-<id> 是家人。
/// 同时返回该账号的外屏端口（家人窗口启动手机服务用）。
#[tauri::command]
fn window_account(
    window: tauri::WebviewWindow,
    auth: State<'_, Arc<Auth>>,
) -> Result<Value, String> {
    let account_id = account_id_for_label(window.label());
    let account = auth.account(&account_id)?;
    let port = account.as_ref().map(|a| a.companion_port).unwrap_or(0);
    Ok(json!({ "accountId": account_id, "port": port }))
}

#[tauri::command]
fn auth_needs_setup(window: tauri::WebviewWindow, auth: State<'_, Arc<Auth>>) -> Result<bool, String> {
    require_owner_window(&window)?;
    Ok(!auth.owner_exists()?)
}

#[tauri::command]
fn auth_setup_owner(
    window: tauri::WebviewWindow,
    auth: State<'_, Arc<Auth>>,
    username: String,
    password: String,
    display_name: String,
) -> Result<auth::AuthResult, String> {
    require_owner_window(&window)?;
    auth.setup_owner(&username, &password, &display_name)
}

#[tauri::command]
fn auth_login(
    window: tauri::WebviewWindow,
    auth: State<'_, Arc<Auth>>,
    username: String,
    password: String,
) -> Result<auth::AuthResult, String> {
    require_owner_window(&window)?;
    auth.login(&username, &password)
}

#[tauri::command]
fn auth_me(
    window: tauri::WebviewWindow,
    auth: State<'_, Arc<Auth>>,
    token: String,
) -> Result<Option<Account>, String> {
    require_owner_window(&window)?;
    auth.session_account(&token)
}

#[tauri::command]
fn auth_logout(
    window: tauri::WebviewWindow,
    auth: State<'_, Arc<Auth>>,
    token: String,
) -> Result<(), String> {
    require_owner_window(&window)?;
    auth.logout(&token)
}

/// 桌面端自动登录 token 存进 auth.db（随数据目录迁移，不依赖 WebView2 localStorage）
#[tauri::command]
fn desktop_token_get(
    window: tauri::WebviewWindow,
    auth: State<'_, Arc<Auth>>,
) -> Result<Option<String>, String> {
    require_owner_window(&window)?;
    auth.desktop_state_get("authToken")
}

#[tauri::command]
fn desktop_token_set(
    window: tauri::WebviewWindow,
    auth: State<'_, Arc<Auth>>,
    token: Option<String>,
) -> Result<(), String> {
    require_owner_window(&window)?;
    let value = token.filter(|t| !t.trim().is_empty());
    auth.desktop_state_set("authToken", value.as_deref())
}

/// 任务面板首次引导是否已经看过：全局状态，存在 auth.db
#[tauri::command]
fn desktop_onboarded_get(auth: State<'_, Arc<Auth>>) -> Result<bool, String> {
    Ok(auth.desktop_state_get("onboarded")?.as_deref() == Some("1"))
}

#[tauri::command]
fn desktop_onboarded_set(auth: State<'_, Arc<Auth>>) -> Result<(), String> {
    auth.desktop_state_set("onboarded", Some("1"))
}

#[tauri::command]
fn auth_list_accounts(
    window: tauri::WebviewWindow,
    auth: State<'_, Arc<Auth>>,
    token: String,
) -> Result<Vec<Account>, String> {
    require_owner_window(&window)?;
    require_owner(&auth, &token)?;
    auth.list_accounts()
}

/// 主人创建家人账号，并立即打开它的隐藏宿主窗口（手机服务随后自动启动）
/// 注：必须是 async —— 同步命令在 Windows 主线程内建窗口会死锁（build 等主线程泵消息）。
#[tauri::command]
async fn account_create(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    auth: State<'_, Arc<Auth>>,
    token: String,
    username: String,
    display_name: String,
) -> Result<Account, String> {
    require_owner_window(&window)?;
    require_owner(&auth, &token)?;
    let account = auth.create_account(&username, &display_name)?;
    if let Err(e) = ensure_account_window(&app, &account.id) {
        eprintln!("家人空间窗口创建失败（{}）：{e}", account.id);
        return Err(format!("账号已创建，但家人空间启动失败：{e}"));
    }
    Ok(account)
}

/// 生成配对码 + 手机地址；家人账号用分配端口，主人用当前外屏端口
#[tauri::command]
fn account_pair_code(
    window: tauri::WebviewWindow,
    auth: State<'_, Arc<Auth>>,
    token: String,
    account_id: String,
    port: Option<u16>,
) -> Result<Value, String> {
    require_owner_window(&window)?;
    require_owner(&auth, &token)?;
    let account = auth
        .account(&account_id)?
        .ok_or_else(|| "账号不存在".to_string())?;
    let (code, expires_at) = auth.create_pair_code(&account_id)?;
    let port = port
        .filter(|p| *p > 0)
        .unwrap_or(account.companion_port)
        .max(1);
    let url = companion::url_for(port);
    Ok(json!({
        "code": code,
        "expiresAt": expires_at,
        "url": url,
        "pairUrl": format!("{url}/?pair={code}"),
    }))
}

/// 删除家人账号：先删 auth 记录，再拉黑 DbRegistry、停手机服务、关隐藏窗口，
/// 最后删库文件。拉黑保证在途保存无法把刚删掉的库重新建出来。
#[tauri::command]
async fn account_delete(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    auth: State<'_, Arc<Auth>>,
    registry: State<'_, CompanionRegistry>,
    db: State<'_, DbRegistry>,
    token: String,
    account_id: String,
) -> Result<(), String> {
    require_owner_window(&window)?;
    require_owner(&auth, &token)?;
    auth.delete_account(&account_id)?;
    db.mark_removed(&account_id)?;
    companion::stop(&registry, &account_id);
    if let Some(w) = app.get_webview_window(&window_label_for(&account_id)) {
        let _ = w.close();
    }
    // 窗口关闭 / 在途保存释放连接需要一点时间，失败就短暂重试
    let mut last_err = String::new();
    for _ in 0..10 {
        match db.remove_files(&account_id) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = e;
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
        }
    }
    Err(last_err)
}

/// 读该账号的界面设置（存各自 SQLite，不再用共享 localStorage）
#[tauri::command]
fn settings_load(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
) -> Result<Option<String>, String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let conn = handle.lock().map_err(|e| e.to_string())?;
    conn.query_row("SELECT data FROM settings WHERE id = 1", [], |r| {
        r.get::<_, String>(0)
    })
    .optional()
    .map_err(|e| e.to_string())
}

/// 写该账号的界面设置
#[tauri::command]
fn settings_save(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    data: String,
) -> Result<(), String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let conn = handle.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO settings (id, data) VALUES (1, ?1)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data",
        params![data],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 启动时为所有家人账号打开隐藏宿主窗口（由主窗登录后调用）
/// 注：同上，必须 async 才能安全建窗。
#[tauri::command]
async fn accounts_bootstrap(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    auth: State<'_, Arc<Auth>>,
    token: String,
) -> Result<Vec<Account>, String> {
    require_owner_window(&window)?;
    require_owner(&auth, &token)?;
    let accounts = auth.list_accounts()?;
    for account in accounts.iter().filter(|a| !a.is_owner) {
        if let Err(e) = ensure_account_window(&app, &account.id) {
            eprintln!("家人空间窗口创建失败（{}）：{e}", account.id);
        }
    }
    Ok(accounts)
}

/// 家人账号的隐藏宿主窗口：不可见、不占任务栏，只负责跑该账号的状态机与手机服务
fn ensure_account_window(app: &tauri::AppHandle, account_id: &str) -> Result<(), String> {
    let label = window_label_for(account_id);
    if app.get_webview_window(&label).is_some() {
        // 已存在就保持原样，避免重载正在计时的家人窗口
        return Ok(());
    }
    let built = WebviewWindowBuilder::new(app, label.clone(), WebviewUrl::App("index.html".into()))
        .title("TimeStack 家庭空间")
        .visible(false)
        .skip_taskbar(true)
        .inner_size(480.0, 320.0)
        .disable_drag_drop_handler()
        .data_directory(webview_data_dir(app))
        .build();
    match built {
        Ok(_) => Ok(()),
        // 并发调用（如 StrictMode 双跑 bootstrap）时可能已被另一个线程建好
        Err(_) if app.get_webview_window(&label).is_some() => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// 前台程序采集：开关与参数（前端设置变化时调用）
#[tauri::command]
fn appfocus_set(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppFocus>>,
    enabled: bool,
    poll_ms: u32,
    idle_ms: u32,
    record_titles: bool,
) -> Result<(), String> {
    require_owner_window(&window)?;
    let shared = state.inner().clone();
    shared.poll_ms.store(poll_ms.max(500), Ordering::Relaxed);
    shared.idle_ms.store(idle_ms, Ordering::Relaxed);
    shared.record_titles.store(record_titles, Ordering::Relaxed);
    let was = shared.enabled.swap(enabled, Ordering::Relaxed);
    if enabled && !was {
        appfocus::start(app, shared);
    }
    Ok(())
}

/// 区间内程序使用统计（排除离座段，区间边缘自动截断）
/// 采集的是桌面 App 的使用情况；TimeStack 自己只是计时器，算进来会虚增「其他」
const SELF_APP_FILTER: &str = "LOWER(app) NOT IN ('time-stack.exe', 'timestack.exe')";

#[tauri::command]
async fn app_usage(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    start_ms: i64,
    end_ms: i64,
) -> Result<Value, String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let conn = handle.lock().map_err(|e| e.to_string())?;
    let mut apps = Vec::new();
    let mut stmt = conn
        .prepare(&format!(
            "SELECT app, SUM(MIN(end_ms, ?2) - MAX(start_ms, ?1)) AS ms
             FROM app_events WHERE afk = 0 AND {SELF_APP_FILTER} AND start_ms < ?2 AND end_ms > ?1
             GROUP BY app ORDER BY ms DESC LIMIT 50",
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![start_ms, end_ms], |r| {
            Ok(json!({ "app": r.get::<_, String>(0)?, "ms": r.get::<_, i64>(1)? }))
        })
        .map_err(|e| e.to_string())?;
    for row in rows {
        apps.push(row.map_err(|e| e.to_string())?);
    }
    let afk_ms: i64 = conn
        .query_row(
            &format!(
                "SELECT COALESCE(SUM(MIN(end_ms, ?2) - MAX(start_ms, ?1)), 0)
                 FROM app_events WHERE afk = 1 AND {SELF_APP_FILTER} AND start_ms < ?2 AND end_ms > ?1",
            ),
            params![start_ms, end_ms],
            |r| r.get(0),
        )
        .unwrap_or(0);
    // 常用窗口标题：只在用户开启「记录窗口标题」后才有数据
    let mut titles = Vec::new();
    let mut tstmt = conn
        .prepare(&format!(
            "SELECT app, title, SUM(MIN(end_ms, ?2) - MAX(start_ms, ?1)) AS ms
             FROM app_events
             WHERE afk = 0 AND {SELF_APP_FILTER} AND start_ms < ?2 AND end_ms > ?1 AND TRIM(title) <> ''
             GROUP BY app, title ORDER BY ms DESC LIMIT 20",
        ))
        .map_err(|e| e.to_string())?;
    let trows = tstmt
        .query_map(params![start_ms, end_ms], |r| {
            Ok(json!({
                "app": r.get::<_, String>(0)?,
                "title": r.get::<_, String>(1)?,
                "ms": r.get::<_, i64>(2)?,
            }))
        })
        .map_err(|e| e.to_string())?;
    for row in trows {
        titles.push(row.map_err(|e| e.to_string())?);
    }
    Ok(json!({ "apps": apps, "afkMs": afk_ms, "titles": titles }))
}

/// 区间内的前台程序时间线：按事件返回，前端按本地日期画成条形图。
/// 只取最近 8000 段（单日/周视图远小于这个量级），避免年视图把大 JSON 推给前端。
#[tauri::command]
async fn app_timeline(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    start_ms: i64,
    end_ms: i64,
) -> Result<Value, String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let conn = handle.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(&format!(
            "SELECT MAX(start_ms, ?1) AS s, MIN(end_ms, ?2) AS e, app, title, afk
             FROM app_events WHERE {SELF_APP_FILTER} AND start_ms < ?2 AND end_ms > ?1
             ORDER BY start_ms DESC LIMIT 8000",
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![start_ms, end_ms], |r| {
            Ok(json!({
                "startMs": r.get::<_, i64>(0)?,
                "endMs": r.get::<_, i64>(1)?,
                "app": r.get::<_, String>(2)?,
                "title": r.get::<_, String>(3)?,
                "afk": r.get::<_, i64>(4)? != 0,
            }))
        })
        .map_err(|e| e.to_string())?;
    let mut segments = Vec::new();
    for row in rows {
        segments.push(row.map_err(|e| e.to_string())?);
    }
    segments.reverse();
    Ok(json!({ "segments": segments }))
}

/// 全局快捷键的当前配置：组合（规范化后的字符串）→ 动作
struct Hotkeys {
    /// 组合（规范化后的字符串）→ 动作
    map: Mutex<HashMap<String, String>>,
    /// 配置代号：旧配置的延迟重试不能把新配置里的键又偷偷加回来
    generation: AtomicU64,
}

impl Hotkeys {
    fn new() -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
            generation: AtomicU64::new(0),
        }
    }
}

#[derive(serde::Deserialize)]
struct HotkeyBinding {
    action: String,
    accelerator: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct HotkeyResult {
    action: String,
    accelerator: String,
    ok: bool,
    error: Option<String>,
}

fn default_hotkeys() -> Vec<HotkeyBinding> {
    [
        ("toggle-main", "ctrl+alt+t"),
        ("toggle-mini", "ctrl+alt+m"),
        ("stop", "ctrl+alt+s"),
        ("switch", "ctrl+alt+k"),
    ]
    .into_iter()
    .map(|(action, accelerator)| HotkeyBinding {
        action: action.to_string(),
        accelerator: accelerator.to_string(),
    })
    .collect()
}

/// 用户写的 `Ctrl+Alt+K` 和插件回调给的 `control+alt+keyk` 统一成同一个写法，
/// 两边用同一个函数，map 里才查得到。
fn canon_accel(raw: &str) -> Option<String> {
    raw.trim().parse::<Shortcut>().ok().map(|s| s.into_string())
}

/// 注册失败时延迟重试：重启应用时旧进程可能还没退出、还占着热键，
/// 第一次会报 `HotKey already registered`；隔一会儿再试，等旧进程退干净就好了。
/// 两次都不行，才认为是真的被别的软件占用。
fn spawn_hotkey_retry(
    app: tauri::AppHandle,
    key: String,
    action: String,
    generation: u64,
    left: u8,
) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1500));
        let inner = app.clone();
        let _ = app.run_on_main_thread(move || {
            let state = inner.state::<Hotkeys>();
            // 配置已经换过一轮了，别再注册旧键
            if state.generation.load(Ordering::Relaxed) != generation {
                return;
            }
            if inner.global_shortcut().register(key.as_str()).is_ok() {
                if let Ok(mut m) = state.map.lock() {
                    m.insert(key.clone(), action.clone());
                }
                return;
            }
            if left > 0 {
                spawn_hotkey_retry(inner.clone(), key.clone(), action.clone(), generation, left - 1);
            } else {
                eprintln!(
                    "全局快捷键 {key} 被其他程序占用，注册失败：可在 设置 → 通用 → 全局快捷键 换一组或清空"
                );
            }
        });
    });
}

/// 按一份配置重新注册：先全部注销，再逐个注册，返回每个组合的结果（设置页要显示冲突原因）。
fn apply_hotkeys(app: &tauri::AppHandle, bindings: Vec<HotkeyBinding>) -> Vec<HotkeyResult> {
    let state = app.state::<Hotkeys>();
    let generation = state.generation.fetch_add(1, Ordering::Relaxed) + 1;
    let _ = app.global_shortcut().unregister_all();
    let mut map: HashMap<String, String> = HashMap::new();
    let mut results: Vec<HotkeyResult> = Vec::with_capacity(bindings.len());
    for b in bindings {
        // 留空 = 用户明确不要这个快捷键（例如不用迷你条）：跳过注册，不算错误
        let raw = b.accelerator.trim().to_string();
        let (accelerator, error) = if raw.is_empty() {
            (String::new(), None)
        } else {
            match canon_accel(&raw) {
                None => (raw.clone(), Some("组合写法不对，例如 Ctrl+Alt+K".to_string())),
                Some(key) if map.contains_key(&key) => {
                    (key, Some("和另一个动作用了同一组键".to_string()))
                }
                Some(key) => match app.global_shortcut().register(key.as_str()) {
                    Ok(()) => {
                        map.insert(key.clone(), b.action.clone());
                        (key, None)
                    }
                    Err(e) => {
                        spawn_hotkey_retry(app.clone(), key.clone(), b.action.clone(), generation, 2);
                        (key, Some(e.to_string()))
                    }
                },
            }
        };
        results.push(HotkeyResult {
            action: b.action,
            accelerator,
            ok: error.is_none(),
            error,
        });
    }
    if let Ok(mut m) = state.map.lock() {
        *m = map;
    }
    results
}

/// 设置页改快捷键：重新注册并回报每一组是否成功（被别的软件占用时能当场看见）
#[tauri::command]
fn hotkeys_apply(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    bindings: Vec<HotkeyBinding>,
) -> Result<Vec<HotkeyResult>, String> {
    if window.label() != "main" {
        return Err("只有主窗口可以修改快捷键".into());
    }
    Ok(apply_hotkeys(&app, bindings))
}

/// 从设置 JSON 里取出快捷键配置；没有 hotkeys 字段返回 None（调用方用默认值）。
/// 空字符串是「用户明确不要这一项」，要原样保留。
fn hotkeys_from_settings(raw: &str) -> Option<Vec<HotkeyBinding>> {
    let settings: Value = serde_json::from_str(raw).ok()?;
    let h = settings.get("hotkeys")?;
    let pick = |key: &str, fallback: &str| {
        h.get(key)
            .and_then(Value::as_str)
            .unwrap_or(fallback)
            .to_string()
    };
    Some(vec![
        HotkeyBinding {
            action: "toggle-main".into(),
            accelerator: pick("toggleMain", "ctrl+alt+t"),
        },
        HotkeyBinding {
            action: "toggle-mini".into(),
            accelerator: pick("toggleMini", "ctrl+alt+m"),
        },
        HotkeyBinding {
            action: "stop".into(),
            accelerator: pick("stop", "ctrl+alt+s"),
        },
        HotkeyBinding {
            action: "switch".into(),
            accelerator: pick("quickSwitch", "ctrl+alt+k"),
        },
    ])
}

/// 启动时读主人库里保存的快捷键配置：有配置就按配置注册，完全不碰默认值。
/// 以前是先注册默认值、等前端起来再覆盖——用户明明把迷你条改成了 Ctrl+Alt+N，
/// 启动瞬间还是会去抢 Ctrl+Alt+M，被别的软件占着就打印冲突日志（纯噪音）。
fn saved_hotkeys(app: &tauri::AppHandle) -> Option<Vec<HotkeyBinding>> {
    let db = app.state::<DbRegistry>();
    let handle = db.get("owner").ok()?;
    let conn = handle.lock().ok()?;
    let raw: String = conn
        .query_row("SELECT data FROM settings WHERE id = 1", [], |r| r.get(0))
        .optional()
        .ok()??;
    hotkeys_from_settings(&raw)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 单实例：第二个进程直接退出，把已在运行的主窗亮出来。
        // 两个进程同时开同一个库，就是「旧内存覆盖新数据」的来源之一。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .setup(|app| {
            // 数据根：默认 %APPDATA%\timestack；旧版布局（旧默认 / 旧锚点）在这里一次性兼容迁移。
            // 旧目录复制后保留不删；自定义目录不可用（外接盘没插等）时退回可用位置，至少能启动。
            let default_root = default_data_root(app.handle())?;
            let legacy_root = legacy_data_root(app.handle())?;
            let mut dir = resolve_and_migrate_data_root(&default_root, &legacy_root)?;
            if !dir_writable(&dir) {
                dir = if dir_usable(&legacy_root) && has_app_data(&legacy_root) {
                    legacy_root.clone()
                } else {
                    default_root.clone()
                };
                std::fs::create_dir_all(&dir)?;
            }
            let auth = Arc::new(Auth::open(&dir)?);
            app.manage(DbRegistry::new(dir.clone()));
            app.manage(auth);
            app.manage(CompanionRegistry::new());
            app.manage(Arc::new(AppFocus::new()));
            app.manage(Mutex::new(QuitState::default()));
            app.manage(Hotkeys::new());

            // 主窗在配置里设为不自动创建：等数据根迁移完成后再手动建，
            // 这样 WebView2 用户数据目录可以指定到 <数据根>\webview2，随数据目录一起走。
            let webview_dir = dir.join(WEBVIEW_DIR_NAME);
            app.manage(WebviewDataDir(Mutex::new(webview_dir.clone())));
            let main_config = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
                .ok_or("缺少主窗口配置 main")?;
            let mut custom_webview = true;
            if let Err(e) = WebviewWindowBuilder::from_config(app.handle(), &main_config)?
                .data_directory(webview_dir.clone())
                .build()
            {
                eprintln!(
                    "WebView2 自定义目录不可用（{}）：{e}，回退到系统默认目录",
                    webview_dir.display()
                );
                custom_webview = false;
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.destroy();
                }
                let fallback = app.path().app_local_data_dir()?;
                if let Some(state) = app.try_state::<WebviewDataDir>() {
                    if let Ok(mut p) = state.0.lock() {
                        *p = fallback.clone();
                    }
                }
                WebviewWindowBuilder::from_config(app.handle(), &main_config)?
                    .data_directory(fallback)
                    .build()?;
            }
            if custom_webview {
                // 新 WebView2 目录已经成功启动：清掉旧版留在 %LOCALAPPDATA% 的 EBWebView 缓存。
                // 里面只是浏览器缓存，登录 token / 引导标记已经保存进数据根里的 auth.db。
                if let Ok(local) = app.path().app_local_data_dir() {
                    cleanup_legacy_webview_profile(local.join("EBWebView"), webview_dir.clone());
                }
            }

            // 托盘：左键显示/隐藏主窗，右键菜单（迷你条 / 退出）
            let toggle_main = MenuItem::with_id(app, "toggle-main", "显示 / 隐藏主窗口", true, None::<&str>)?;
            let mini_item = MenuItem::with_id(app, "toggle-mini", "迷你条", true, None::<&str>)?;
            let switch_item = MenuItem::with_id(app, "quick-switch", "快速切换…", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出 TimeStack", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &toggle_main,
                    &PredefinedMenuItem::separator(app)?,
                    &mini_item,
                    &switch_item,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?;
            let _tray = TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("TimeStack")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "toggle-main" => toggle_main_window(app),
                    "toggle-mini" => {
                        tauri::async_runtime::spawn(toggle_mini(app.clone()));
                    }
                    "quick-switch" => {
                        tauri::async_runtime::spawn(toggle_switch(app.clone()));
                    }
                    "quit" => {
                        let _ = request_quit(app.clone(), app.state::<Mutex<QuitState>>());
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            // 按库里保存的快捷键注册（没有配置才退回默认值）。
            // 这里失败不打印：冲突会在设置页对应那一行显示；后台还会重试。
            let bindings = saved_hotkeys(app.handle()).unwrap_or_else(default_hotkeys);
            let _ = apply_hotkeys(app.handle(), bindings);
            Ok(())
        })
        .on_window_event(|window, event| {
            // 主窗点 × = 隐藏到托盘继续计时，真正退出走托盘菜单「退出」
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            db_load, db_save, db_path, idle_ms, session_locked, alarm_sound, start_window_drag, request_quit, quit_ack, toggle_mini, show_main, export_text_file, mini_snapshot,
            toggle_switch, hide_switch, warm_switch, switch_data, hotkeys_apply,
            db_segments_range, backup_now, backup_list, backup_restore, backup_status, backup_prune_now,
            data_dir_info, data_dir_move, data_dir_reset, open_data_dir, restart_app, pick_data_dir, disk_recommendations,
            templates_list, template_save_file, template_delete_file, templates_seed_defaults,
            attachment_save, attachment_read, attachment_delete, export_backup_zip, restore_backup_zip, attachment_cleanup,
            companion_start, companion_stop, companion_state, companion_appusage, companion_remind, companion_clients, companion_peers, jira_sync,
            window_account, auth_needs_setup, auth_setup_owner, auth_login, auth_me,
            auth_logout, desktop_token_get, desktop_token_set, desktop_onboarded_get, desktop_onboarded_set,
            auth_list_accounts, account_create, account_pair_code,
            account_delete, accounts_bootstrap,
            settings_load, settings_save,
            appfocus_set, app_usage, app_timeline
        ])
        // 全局快捷键：动作由设置里的配置决定，这里只按组合查表转发
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state != ShortcutState::Pressed {
                        return;
                    }
                    let key = shortcut.into_string();
                    let action = app
                        .try_state::<Hotkeys>()
                        .and_then(|state| state.map.lock().ok().and_then(|m| m.get(&key).cloned()));
                    match action.as_deref() {
                        Some("toggle-main") => toggle_main_window(app),
                        Some("toggle-mini") => {
                            // 必须是 spawn：直接调用只会拿到一个没被轮询的 Future，什么也不会发生
                            tauri::async_runtime::spawn(toggle_mini(app.clone()));
                        }
                        Some("stop") => {
                            let _ = app.emit("quick-stop", ());
                        }
                        Some("switch") => {
                            tauri::async_runtime::spawn(toggle_switch(app.clone()));
                        }
                        _ => {}
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .run(tauri::generate_context!())
        .expect("error while running TimeStack");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unloaded_snapshot_is_detected() {
        let empty = json!({
            "slots": [], "tasks": [], "alarms": [], "segments": [],
            "stack": [], "active": null, "sessionSeq": 0
        });
        assert!(looks_like_unloaded(&empty));

        let has_slot = json!({
            "slots": [json!({ "id": "dev" })], "tasks": [], "alarms": [], "segments": [],
            "stack": [], "active": null, "sessionSeq": 0
        });
        assert!(!looks_like_unloaded(&has_slot));

        let has_task = json!({
            "slots": [], "tasks": [json!({ "id": "t1" })], "alarms": [], "segments": [],
            "stack": [], "active": null, "sessionSeq": 0
        });
        assert!(!looks_like_unloaded(&has_task));

        let used = json!({
            "slots": [], "tasks": [], "alarms": [], "segments": [],
            "stack": [], "active": null, "sessionSeq": 7
        });
        assert!(!looks_like_unloaded(&used));
    }

    #[test]
    fn db_has_data_reflects_content() {
        let conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();
        assert!(!db_has_data(&conn).unwrap());

        conn.execute("INSERT INTO slots (id, sort, data) VALUES ('dev', 0, '{}')", [])
            .unwrap();
        assert!(db_has_data(&conn).unwrap());
    }

    #[test]
    fn db_has_data_sees_task_table() {
        let conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();
        assert!(!db_has_data(&conn).unwrap());
        conn.execute("INSERT INTO tasks (id, sort, data) VALUES ('t1', 0, '{}')", [])
            .unwrap();
        assert!(db_has_data(&conn).unwrap());
    }

    fn sample(tasks: usize) -> Value {
        json!({
            "slots": [json!({ "id": "dev", "name": "研发" })],
            "tasks": (0..tasks)
                .map(|i| json!({ "id": format!("t{i}"), "text": format!("任务{i}") }))
                .collect::<Vec<_>>(),
            "alarms": [],
            "segments": [],
            "active": null,
            "stack": [],
            "sessionSeq": 1,
        })
    }

    #[test]
    fn write_atomic_replaces_whole_file() {
        let dir = std::env::temp_dir().join(format!("ts-atomic-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("b-1-1-0-0-0.json");
        write_atomic(&path, b"hello").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "hello");
        write_atomic(&path, b"world").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "world");
        let names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, ["b-1-1-0-0-0.json"], "不应该留下临时文件");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_db_is_rebuilt_from_latest_backup() {
        let dir = std::env::temp_dir().join(format!("ts-recover-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = DbRegistry::new(dir.clone());
        {
            let handle = db.get("owner").unwrap();
            let mut conn = handle.lock().unwrap();
            save_snapshot(&mut conn, &sample(2), &[], false, None, "main").unwrap();
        }
        db.make_backup("owner", &db.get("owner").unwrap().lock().unwrap(), false, 0)
            .unwrap();
        // 备份之后又存了一份更新的数据：恢复出来的应该是备份那一刻的内容
        {
            let handle = db.get("owner").unwrap();
            let mut conn = handle.lock().unwrap();
            save_snapshot(&mut conn, &sample(1), &[], false, None, "main").unwrap();
        }
        db.close("owner");
        let path = db.path_for("owner");
        std::fs::write(&path, b"this is not a sqlite database at all").unwrap();
        for suffix in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.to_string_lossy()));
        }

        let (file, _stamp, bad) = recover_from_backup(&db, "owner").expect("应能从备份恢复");
        assert!(file.starts_with("b-"), "用的是备份文件：{file}");
        assert!(PathBuf::from(&bad).exists(), "坏文件要留着，不能删");
        let handle = db.get("owner").unwrap();
        let conn = handle.lock().unwrap();
        assert!(!db_is_corrupt(&conn), "重建后的库必须是好的");
        assert_eq!(read_snapshot(&conn).unwrap()["tasks"].as_array().unwrap().len(), 2);
        drop(conn);
        drop(handle);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn recovery_without_usable_backup_keeps_files() {
        let dir = std::env::temp_dir().join(format!("ts-norecover-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = DbRegistry::new(dir.clone());
        let path = db.path_for("owner");
        std::fs::write(&path, b"broken").unwrap();
        assert!(recover_from_backup(&db, "owner").is_none());
        assert_eq!(std::fs::read(&path).unwrap(), b"broken", "没有可用备份时坏文件原样不动");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_base_rev_is_rejected() {
        let mut conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();
        let s = sample(1);
        assert_eq!(save_snapshot(&mut conn, &s, &[], false, Some(0), "main").unwrap(), 1);
        // 库已经是版本 1，还按版本 0 写 → 拒绝，库里什么都不变
        let err = save_snapshot(&mut conn, &s, &[], false, Some(0), "main").unwrap_err();
        assert!(err.starts_with(ERR_STALE));
        assert_eq!(db_rev(&conn).unwrap(), 1);
        // 恢复备份是故意覆盖，不看版本
        assert_eq!(save_snapshot(&mut conn, &s, &[], true, Some(0), "main").unwrap(), 2);
    }

    #[test]
    fn tasks_sync_by_id_and_round_trip() {
        let mut conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();
        save_snapshot(&mut conn, &sample(3), &[], false, None, "main").unwrap();
        let snap = read_snapshot(&conn).unwrap();
        let ids: Vec<&str> = snap["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["t0", "t1", "t2"]);

        // 快照里少了的按 id 删掉，剩下的原样保留
        save_snapshot(&mut conn, &sample(1), &[], false, None, "main").unwrap();
        assert_eq!(arr_len(&read_snapshot(&conn).unwrap(), "tasks"), 1);
    }

    #[test]
    fn focus_state_round_trips() {
        let mut conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();
        let mut s = sample(0);
        s["focus"] = json!({ "startedAt": 1, "endsAt": 2, "plannedMin": 25, "label": "专注", "interruptCount": 0 });
        s["focusSessions"] = json!([{ "id": "fs1", "label": "专注", "startedAt": 1, "endedAt": 2, "plannedMin": 25, "interruptCount": 0, "completed": true }]);
        save_snapshot(&mut conn, &s, &[], false, None, "main").unwrap();
        let snap = read_snapshot(&conn).unwrap();
        assert_eq!(snap["focus"]["plannedMin"], json!(25));
        assert_eq!(arr_len(&snap, "focusSessions"), 1);
    }

    #[test]
    fn legacy_runtime_tasks_move_to_table() {
        let conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();
        // 旧版写法：任务和提醒塞在 runtime_state 的 JSON 里
        let runtime = json!({
            "tasks": [json!({ "id": "a" }), json!({ "id": "b" })],
            "alarms": [json!({ "id": "x" })],
            "sessionSeq": 5
        });
        conn.execute(
            "INSERT INTO runtime_state (id, data) VALUES (1, ?1)",
            params![runtime.to_string()],
        )
        .unwrap();
        // 表里还留着更早的残留行：迁移时以 JSON 为准清掉
        conn.execute("INSERT INTO tasks (id, sort, data) VALUES ('old', 0, '{}')", [])
            .unwrap();
        migrate_runtime(&conn).unwrap();

        let snap = read_snapshot(&conn).unwrap();
        assert_eq!(arr_len(&snap, "tasks"), 2);
        assert_eq!(arr_len(&snap, "alarms"), 1);
        assert_eq!(snap["sessionSeq"], json!(5));
        let left: String = conn
            .query_row("SELECT data FROM runtime_state WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert!(!left.contains("\"tasks\"") && !left.contains("\"alarms\""));
    }

    #[test]
    fn save_log_records_each_save() {
        let mut conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();
        save_snapshot(&mut conn, &sample(2), &[], false, None, "main").unwrap();
        save_snapshot(&mut conn, &sample(0), &[], true, None, "acct-u1").unwrap();
        let rows: Vec<(i64, String, i64, i64)> = {
            let mut stmt = conn
                .prepare("SELECT rev, window, tasks, forced FROM save_log ORDER BY id")
                .unwrap();
            let mapped = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                .unwrap();
            mapped.collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        assert_eq!(
            rows,
            vec![
                (1, "main".to_string(), 2, 0),
                (2, "acct-u1".to_string(), 0, 1)
            ]
        );
    }

    #[test]
    fn backup_retention_keeps_hourly_and_daily() {
        let day = 86_400_000;
        let hour = 3_600_000;
        let now = 100 * day + 10 * hour + 30 * 60_000;
        // 最近 5 小时里每 10 分钟一份：每小时只留最新的一份
        let mut stamps: Vec<i64> = (0..30).map(|i| now - i * 600_000).collect();
        for d in 1..=40 {
            stamps.push(now - d * day);
            stamps.push(now - d * day - hour);
        }
        let keep = backups_to_keep(&stamps, now, 0);
        // 10:30 / 09:50 / 08:50 / 07:50 / 06:50 / 05:50 各留一份
        let hourly: Vec<i64> = (0..30).map(|i| now - i * 600_000).filter(|s| keep.contains(s)).collect();
        assert_eq!(hourly.len(), 6, "小时桶塌缩：{:?}", hourly);
        assert!(keep.contains(&now), "最新的要留");
        assert!(!keep.contains(&(now - 600_000)), "同一小时只留最新");
        assert!(keep.contains(&(now - 28 * 600_000)), "24 小时边界内最老的也留");
        assert!(!keep.contains(&(now - 29 * 600_000)), "同一小时只留最新");
        for d in 2..=30 {
            assert!(keep.contains(&(now - d * day)), "每天留一份：第 {d} 天");
            assert!(!keep.contains(&(now - d * day - hour)), "同一天只留最新");
        }
        // 超过 30 天的不留
        assert!(!keep.contains(&(now - 40 * day)));
    }

    #[test]
    fn backup_names_parse_both_gz_and_plain() {
        assert_eq!(parse_backup_name("b-123-8-3001-100057-40.json.gz"), Some((123, 8, 3001, 100057, 40)));
        assert_eq!(parse_backup_name("b-123-8-3001-100057-40.json"), Some((123, 8, 3001, 100057, 40)));
        assert_eq!(parse_backup_name("b-123-8-3001-100057-40.json.tmp"), None);
        assert_eq!(parse_backup_name("b-123-att"), None);
        assert_eq!(parse_backup_name("not-a-backup.json"), None);
    }

    #[test]
    fn gzip_backup_round_trips_and_shrinks() {
        let dir = std::env::temp_dir().join(format!("ts-gz-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let raw = sample(200).to_string();
        let gz = gzip_bytes(raw.as_bytes()).unwrap();
        assert!(gz.len() > 2 && gz[..2] == [0x1f, 0x8b], "必须是 gzip 头");
        assert!(gz.len() < raw.len(), "应比明文小");
        let path = dir.join(backup_name(1, &sample(200)));
        std::fs::write(&path, &gz).unwrap();
        assert_eq!(read_backup_text(&path).unwrap(), raw);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prune_drops_over_limit_but_keeps_newest_three() {
        // 5 份各 100MB，上限 300MB：从最老的删起，最新 3 份不动
        let sizes: Vec<(i64, u64)> = [500i64, 400, 300, 200, 100]
            .iter()
            .map(|s| (*s, 100 * 1024 * 1024))
            .collect();
        let evicted = evictions_over_limit(&sizes, 300 * 1024 * 1024);
        // 删掉第 4、5 新共 200MB 后剩 300MB，不用再删
        assert_eq!(evicted, vec![200, 100]);
        // 上限为 0 也必须留最新 3 份
        let evicted = evictions_over_limit(&sizes, 0);
        assert_eq!(evicted, vec![200, 100]);
    }

    #[test]
    fn prune_removes_tmp_leftovers() {
        let dir = std::env::temp_dir().join(format!("ts-prune-tmp-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("b-1-1-0-0-0.json.tmp"), b"half").unwrap();
        prune_backups(&dir, now_ms(), 0);
        assert!(!dir.join("b-1-1-0-0-0.json.tmp").exists(), "写一半的临时文件要清掉");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_backups_are_compressed_in_place() {
        let dir = std::env::temp_dir().join(format!("ts-legacy-gz-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let raw = sample(3).to_string();
        std::fs::write(dir.join("b-123-1-3-0-0.json"), &raw).unwrap();
        assert_eq!(compress_legacy_backups(&dir), 1);
        assert!(!dir.join("b-123-1-3-0-0.json").exists(), "明文要删掉");
        let gz = dir.join("b-123-1-3-0-0.json.gz");
        assert!(gz.exists(), "应生成 .json.gz");
        assert_eq!(read_backup_text(&gz).unwrap(), raw);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn entries_prefer_gz_when_both_exist() {
        let dir = std::env::temp_dir().join(format!("ts-dedupe-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("b-1-1-0-0-0.json"), b"{}").unwrap();
        std::fs::write(dir.join("b-1-1-0-0-0.json.gz"), b"gz").unwrap();
        let entries = backup_entries(&dir);
        assert_eq!(entries.len(), 1, "同一时间戳只算一份");
        assert!(entries[0].1.ends_with(".json.gz"), "压缩版优先");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn copy_tree_copies_nested_files() {
        let dir = std::env::temp_dir().join(format!("ts-copytree-{}", now_ms()));
        let src = dir.join("src");
        let dst = dir.join("dst");
        std::fs::create_dir_all(src.join("accounts")).unwrap();
        std::fs::write(src.join("time-stack.db"), b"db").unwrap();
        std::fs::write(src.join("accounts").join("u-1.db"), b"user").unwrap();
        copy_tree(&src, &dst).unwrap();
        assert_eq!(std::fs::read(dst.join("time-stack.db")).unwrap(), b"db");
        assert_eq!(std::fs::read(dst.join("accounts").join("u-1.db")).unwrap(), b"user");
        // src 不存在时视作空目录，不报错
        copy_tree(&dir.join("missing"), &dst).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn norm_path_ignores_case_and_slashes() {
        let dir = std::env::temp_dir().join(format!("ts-norm-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let upper = PathBuf::from(dir.to_string_lossy().to_uppercase());
        assert_eq!(norm_path(&dir), norm_path(&upper));
        let forward = PathBuf::from(dir.to_string_lossy().replace('\\', "/"));
        assert_eq!(norm_path(&dir), norm_path(&forward));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn attachment_refs_covers_segment_task_and_runtime() {
        let mut conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();
        let snap = json!({
            "slots": [json!({ "id": "dev", "name": "研发", "items": [] })],
            "tasks": [json!({
                "id": "t1", "text": "写代码",
                "attachments": [{ "file": "task.png", "thumb": "task_thumb.png" }]
            })],
            "alarms": [],
            "segments": [json!({
                "id": "s1", "startMs": 1, "endMs": 2,
                "slotId": "dev", "slotName": "研发", "itemName": "写代码", "sessionId": "x",
                "attachments": [{ "file": "seg.png", "thumb": "seg_thumb.png" }]
            })],
            "active": {
                "slotId": "dev", "slotName": "研发", "itemName": "写代码", "sessionId": "x",
                "startMs": 3, "accumulatedMs": 0, "note": "",
                "attachments": [{ "file": "active.png" }]
            },
            "stack": [],
            "sessionSeq": 1,
        });
        save_snapshot(&mut conn, &snap, &[], false, None, "main").unwrap();

        let refs = attachment_refs(&conn).unwrap();
        for name in [
            "task.png", "task_thumb.png", "seg.png", "seg_thumb.png", "active.png",
        ] {
            assert!(refs.contains(name), "漏了 {name}：{refs:?}");
        }
        assert!(!refs.contains("stray.png"), "没有引用的文件不该进集合");
    }

    #[test]
    fn accel_is_canonicalized_for_lookup() {
        let base = canon_accel("Ctrl+Alt+K").expect("默认写法要能解析");
        // 用户写法、插件回调写法、大小写/空格不同 → 必须落到同一个 key
        assert_eq!(base, canon_accel("control+alt+keyk").unwrap());
        assert_eq!(base, canon_accel(" alt + ctrl + K ").unwrap());
        assert_eq!(canon_accel("Shift+F2").unwrap(), canon_accel("shift+f2").unwrap());
        assert!(canon_accel("").is_none());
        assert!(canon_accel("Ctrl+Alt").is_none(), "只有修饰键不算组合");
    }

    #[test]
    fn default_hotkeys_are_unique_and_parse() {
        let mut seen = HashSet::new();
        for binding in default_hotkeys() {
            let key = canon_accel(&binding.accelerator).expect("默认组合必须能解析");
            assert!(seen.insert(key), "默认组合重复：{}", binding.accelerator);
        }
        assert_eq!(seen.len(), 4, "主窗 / 迷你条 / 停止 / 切换 各一个");
    }

    #[test]
    fn hotkeys_come_from_saved_settings() {
        // 用户把迷你条改成 Ctrl+Alt+N：启动时不能再碰 Ctrl+Alt+M
        let raw = r#"{"hotkeys":{"toggleMain":"Ctrl+Alt+T","toggleMini":"Ctrl+Alt+N","stop":"Ctrl+Alt+S","quickSwitch":"Ctrl+Alt+K"}}"#;
        let list = hotkeys_from_settings(raw).expect("有 hotkeys 就要用它们");
        let mini = list.iter().find(|b| b.action == "toggle-mini").unwrap();
        assert_eq!(mini.accelerator, "Ctrl+Alt+N");

        // 清空 = 明确不要这一项
        let raw = r#"{"hotkeys":{"toggleMini":""}}"#;
        let list = hotkeys_from_settings(raw).unwrap();
        let mini = list.iter().find(|b| b.action == "toggle-mini").unwrap();
        assert_eq!(mini.accelerator, "");
        // 其它没写的字段补默认
        let main = list.iter().find(|b| b.action == "toggle-main").unwrap();
        assert_eq!(main.accelerator, "ctrl+alt+t");

        // 旧设置没有 hotkeys 字段：交给调用方用默认值
        assert!(hotkeys_from_settings(r#"{"theme":"graphite"}"#).is_none());
        assert!(hotkeys_from_settings("not json").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn fixed_disks_lists_system_drive() {        let disks = fixed_disks();
        assert!(!disks.is_empty(), "至少应该能列出系统盘");
        for (root, free, total) in disks {
            assert!(root.ends_with(":\\"), "盘符格式不对：{root}");
            assert!(total >= free, "总量不该小于剩余：{root}");
        }
    }

    #[test]
    fn mini_snapshot_only_returns_today_and_active_sums() {        let mut conn = Connection::open_in_memory().unwrap();
        init_db(&conn).unwrap();
        let hour = 3_600_000i64;
        let day_start = 1_700_000_000_000i64;
        let now = day_start + 14 * hour;
        let seg = |id: &str, slot: &str, start: i64, end: i64| {
            json!({
                "id": id, "startMs": start, "endMs": end,
                "slotId": slot, "slotName": slot, "itemName": "写代码",
                "sessionId": "s1",
            })
        };
        let snap = json!({
            "slots": [json!({ "id": "dev", "name": "研发", "items": [] }),
                      json!({ "id": "life", "name": "生活", "items": [] })],
            "tasks": [],
            "alarms": [],
            "segments": [
                // 昨天的一小时：不进 todaySegments，也不算今日累计
                seg("s0", "dev", day_start - 20 * hour, day_start - 19 * hour),
                seg("s1", "dev", day_start + 10 * hour, day_start + 11 * hour),
                seg("s2", "life", day_start + 12 * hour, day_start + 13 * hour),
                // 还没结束的一段（被 now 裁掉）
                seg("s3", "dev", day_start + 13 * hour + 30 * 60_000, now + hour),
            ],
            "active": { "slotId": "dev", "slotName": "研发", "itemName": "写代码", "startMs": now },
            "stack": [],
            "sessionSeq": 2,
        });
        save_snapshot(&mut conn, &snap, &[], false, None, "main").unwrap();

        let mini = mini_snapshot_data(&conn, day_start, day_start, now).unwrap();
        assert_eq!(mini["slots"].as_array().unwrap().len(), 2);
        let today = mini["todaySegments"].as_array().unwrap();
        assert_eq!(today.len(), 3, "只返回今天的片段：{today:?}");
        assert_eq!(today[2]["endMs"].as_i64().unwrap(), now, "未结束的段裁到 now");
        // dev 今天 1 小时 + 被裁到 now 的半小时
        assert_eq!(mini["activeSlotTodayMs"].as_i64().unwrap(), hour + 30 * 60_000);
        assert_eq!(mini["activeSlotWeekMs"].as_i64().unwrap(), hour + 30 * 60_000);
        assert_eq!(mini["lastEndMs"].as_i64().unwrap(), day_start + 13 * hour, "只算已经结束的段");
        assert_eq!(mini["active"]["slotId"], "dev");
        assert_eq!(mini["stack"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn template_file_names_are_sanitized() {
        assert_eq!(safe_template_file_name("备考周").as_deref(), Some("备考周.json"));
        assert_eq!(safe_template_file_name("备考周.json").as_deref(), Some("备考周.json"));
        assert_eq!(safe_template_file_name("..\\..\\evil.json").as_deref(), Some("evil.json"));
        assert_eq!(
            safe_template_file_name("a/b:c*d?.json").as_deref(),
            Some("b_c_d_.json")
        );
        assert_eq!(safe_template_file_name("   "), None);
        assert_eq!(safe_template_file_name(".json"), None);
    }

    fn make_test_db(path: &Path, marker: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )
        .unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES ('k', ?1)",
            params![marker],
        )
        .unwrap();
    }

    fn read_test_db(path: &Path) -> String {
        let conn = Connection::open(path).unwrap();
        conn.query_row("SELECT value FROM meta WHERE key = 'k'", [], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn legacy_default_migrates_to_new_root_and_keeps_old() {
        let root = std::env::temp_dir().join(format!("ts-legacy-default-{}", now_ms()));
        let default_root = root.join("roaming").join("timestack");
        let legacy_root = root.join("roaming").join("dev.zem.timestack");
        std::fs::create_dir_all(legacy_root.join("templates")).unwrap();
        std::fs::create_dir_all(legacy_root.join("accounts")).unwrap();
        std::fs::create_dir_all(legacy_root.join("attachments")).unwrap();
        std::fs::create_dir_all(legacy_root.join("backups")).unwrap();
        std::fs::create_dir_all(legacy_root.join("webview2").join("EBWebView")).unwrap();
        make_test_db(&legacy_root.join("time-stack.db"), "old");
        std::fs::write(legacy_root.join("accounts").join("u-abc.db"), b"user").unwrap();
        std::fs::write(legacy_root.join("attachments").join("a.bin"), b"att").unwrap();
        std::fs::write(legacy_root.join("backups").join("b.json.gz"), b"bak").unwrap();
        std::fs::write(legacy_root.join("templates").join("custom.json"), b"legacy custom").unwrap();
        std::fs::write(legacy_root.join("templates").join("工作日.json"), b"old builtin").unwrap();
        std::fs::write(legacy_root.join("webview2").join("EBWebView").join("cache"), b"cache").unwrap();

        // 旧版本 3878700 已经在新固定模板目录里播过种：同名文件以新目录为准，旧目录只补缺失
        std::fs::create_dir_all(default_root.join("templates")).unwrap();
        std::fs::write(default_root.join("templates").join("工作日.json"), b"new builtin").unwrap();
        std::fs::write(default_root.join("templates").join("休息日.json"), b"new rest").unwrap();

        let chosen = resolve_and_migrate_data_root(&default_root, &legacy_root).unwrap();
        assert_eq!(norm_path(&chosen), norm_path(&default_root));
        assert_eq!(read_test_db(&default_root.join("time-stack.db")), "old");
        assert_eq!(std::fs::read(default_root.join("accounts").join("u-abc.db")).unwrap(), b"user");
        assert_eq!(std::fs::read(default_root.join("attachments").join("a.bin")).unwrap(), b"att");
        assert_eq!(std::fs::read(default_root.join("backups").join("b.json.gz")).unwrap(), b"bak");
        assert_eq!(std::fs::read(default_root.join("templates").join("工作日.json")).unwrap(), b"new builtin");
        assert_eq!(std::fs::read(default_root.join("templates").join("休息日.json")).unwrap(), b"new rest");
        assert_eq!(std::fs::read(default_root.join("templates").join("custom.json")).unwrap(), b"legacy custom");
        assert!(!default_root.join("webview2").exists(), "WebView2 缓存不随数据迁移复制");
        // 旧目录原样保留
        assert_eq!(read_test_db(&legacy_root.join("time-stack.db")), "old");
        assert!(legacy_root.join("accounts").join("u-abc.db").exists());
        assert!(!default_root.join(MIGRATION_MARKER).exists());
        assert!(!default_root.join(MIGRATION_STAGING).exists());

        // 再启动一次：幂等，不用旧库覆盖新位置里已经产生的新数据
        make_test_db(&default_root.join("time-stack.db"), "new");
        let chosen2 = resolve_and_migrate_data_root(&default_root, &legacy_root).unwrap();
        assert_eq!(norm_path(&chosen2), norm_path(&default_root));
        assert_eq!(read_test_db(&default_root.join("time-stack.db")), "new");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_custom_anchor_keeps_using_custom_and_moves_fixed_templates() {
        let root = std::env::temp_dir().join(format!("ts-legacy-custom-{}", now_ms()));
        let default_root = root.join("roaming").join("timestack");
        let legacy_root = root.join("roaming").join("dev.zem.timestack");
        let custom = root.join("D").join("TimeStackData");
        std::fs::create_dir_all(&legacy_root).unwrap();
        std::fs::create_dir_all(&custom.join("templates")).unwrap();
        make_test_db(&custom.join("time-stack.db"), "custom");
        std::fs::write(
            legacy_root.join("location.json"),
            json!({ "dataDir": custom.to_string_lossy() }).to_string(),
        )
        .unwrap();
        // 旧版固定模板目录（3878700 的布局）
        std::fs::create_dir_all(default_root.join("templates")).unwrap();
        std::fs::write(default_root.join("templates").join("工作日.json"), b"fixed").unwrap();
        std::fs::write(default_root.join("templates").join("only-old.json"), b"old only").unwrap();
        // 自定义目录里已有的同名模板优先
        std::fs::write(custom.join("templates").join("工作日.json"), b"mine").unwrap();

        let chosen = resolve_and_migrate_data_root(&default_root, &legacy_root).unwrap();
        assert_eq!(norm_path(&chosen), norm_path(&custom));
        assert_eq!(
            read_anchor(&default_root).map(|p| norm_path(&p)),
            Some(norm_path(&custom)),
            "新锚点要指向旧自定义目录"
        );
        assert_eq!(std::fs::read(custom.join("templates").join("工作日.json")).unwrap(), b"mine");
        assert_eq!(std::fs::read(custom.join("templates").join("only-old.json")).unwrap(), b"old only");
        assert!(!default_root.join("templates").exists(), "旧固定模板目录合并成功后移除");
        assert!(legacy_root.join("location.json").exists(), "旧锚点保留不删");
        assert!(!default_root.join("time-stack.db").exists(), "自定义目录模式下不复制数据到默认根");
        assert_eq!(read_test_db(&custom.join("time-stack.db")), "custom");

        // 再次启动直接走新锚点
        let again = resolve_and_migrate_data_root(&default_root, &legacy_root).unwrap();
        assert_eq!(norm_path(&again), norm_path(&custom));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_custom_anchor_unavailable_does_not_migrate_or_rewrite_anchor() {
        let root = std::env::temp_dir().join(format!("ts-legacy-unplugged-{}", now_ms()));
        let default_root = root.join("roaming").join("timestack");
        let legacy_root = root.join("roaming").join("dev.zem.timestack");
        let missing_custom = root.join("unplugged").join("TimeStackData");
        std::fs::create_dir_all(&legacy_root).unwrap();
        make_test_db(&legacy_root.join("time-stack.db"), "fallback-old");
        let old_anchor = json!({ "dataDir": missing_custom.to_string_lossy() }).to_string();
        std::fs::write(legacy_root.join("location.json"), &old_anchor).unwrap();

        let chosen = resolve_and_migrate_data_root(&default_root, &legacy_root).unwrap();
        assert_eq!(norm_path(&chosen), norm_path(&legacy_root), "自定义目录不可用时退回旧默认位置运行");
        assert!(!default_root.join("location.json").exists(), "不改锚点");
        assert!(!default_root.join("time-stack.db").exists(), "不迁移数据");
        assert!(!missing_custom.exists(), "不能顺手创建空的自定义目录");
        assert_eq!(std::fs::read_to_string(legacy_root.join("location.json")).unwrap(), old_anchor);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn interrupted_legacy_migration_cleans_partial_and_retries_from_old() {
        let root = std::env::temp_dir().join(format!("ts-legacy-interrupted-{}", now_ms()));
        let default_root = root.join("roaming").join("timestack");
        let legacy_root = root.join("roaming").join("dev.zem.timestack");
        std::fs::create_dir_all(default_root.join(MIGRATION_STAGING)).unwrap();
        std::fs::create_dir_all(default_root.join("templates")).unwrap();
        std::fs::write(default_root.join("templates").join("工作日.json"), b"keep").unwrap();
        std::fs::write(default_root.join(MIGRATION_MARKER), b"1").unwrap();
        std::fs::write(default_root.join("time-stack.db"), b"partial").unwrap();
        std::fs::write(default_root.join(MIGRATION_STAGING).join("junk"), b"half").unwrap();
        std::fs::create_dir_all(legacy_root.join("accounts")).unwrap();
        make_test_db(&legacy_root.join("time-stack.db"), "old-good");
        std::fs::write(legacy_root.join("accounts").join("u-1.db"), b"user").unwrap();

        let chosen = resolve_and_migrate_data_root(&default_root, &legacy_root).unwrap();
        assert_eq!(norm_path(&chosen), norm_path(&default_root));
        assert_eq!(read_test_db(&default_root.join("time-stack.db")), "old-good");
        assert!(!default_root.join(MIGRATION_MARKER).exists());
        assert!(!default_root.join(MIGRATION_STAGING).exists());
        assert_eq!(std::fs::read(default_root.join("templates").join("工作日.json")).unwrap(), b"keep");
        assert_eq!(read_test_db(&legacy_root.join("time-stack.db")), "old-good");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn copy_app_data_and_size_skip_webview2_and_anchor() {
        let root = std::env::temp_dir().join(format!("ts-copy-data-{}", now_ms()));
        let src = root.join("src");
        let dst = root.join("dst");
        std::fs::create_dir_all(src.join("templates")).unwrap();
        std::fs::create_dir_all(src.join("attachments")).unwrap();
        std::fs::create_dir_all(src.join("webview2").join("EBWebView")).unwrap();
        std::fs::write(src.join("time-stack.db"), b"1234567890").unwrap(); // 10
        std::fs::write(src.join("templates").join("t.json"), b"12345").unwrap(); // 5
        std::fs::write(src.join("attachments").join("a.bin"), b"att").unwrap(); // 3
        std::fs::write(src.join("webview2").join("EBWebView").join("cache"), vec![0u8; 4096]).unwrap();
        std::fs::write(src.join("location.json"), b"{\"dataDir\":\"x\"}").unwrap();
        assert_eq!(app_data_bytes(&src), 18, "占用统计排除 WebView2 缓存和锚点文件");

        copy_app_data(&src, &dst).unwrap();
        assert!(dst.join("time-stack.db").exists());
        assert!(dst.join("templates").join("t.json").exists());
        assert!(dst.join("attachments").join("a.bin").exists());
        assert!(!dst.join("webview2").exists(), "WebView2 缓存不随数据目录复制");
        assert!(!dst.join("location.json").exists(), "锚点由 write_location 单独管理");
        let _ = std::fs::remove_dir_all(&root);
    }
}
