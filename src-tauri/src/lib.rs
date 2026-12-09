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
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub type DbHandle = Arc<Mutex<Connection>>;

/// 按账号懒加载 SQLite：主人沿用 time-stack.db，家人用 accounts/<id>.db。
/// 每个账号一个独立文件，避免任何一条 SQL 漏掉 account 条件就把数据串给别人。
pub struct DbRegistry {
    dir: PathBuf,
    conns: Mutex<HashMap<String, DbHandle>>,
    /// 已删除的账号：先拉黑再删文件，防止删除过程中被挂起的保存重新建库
    removed: Mutex<HashSet<String>>,
}

impl DbRegistry {
    fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            conns: Mutex::new(HashMap::new()),
            removed: Mutex::new(HashSet::new()),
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
    fn get(&self, account_id: &str) -> Result<DbHandle, String> {
        if !valid_account_id(account_id) {
            return Err("账号不存在".into());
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
        "#,
    )?;
    // 旧库升级：忽略「列已存在」错误
    let _ = conn.execute(
        "ALTER TABLE segments ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'",
        [],
    );
    // 备注写入/修改时间（毫秒）；旧记录为 NULL，前端不显示时间
    let _ = conn.execute("ALTER TABLE segments ADD COLUMN note_at INTEGER", []);
    Ok(())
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
fn export_backup_zip(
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
fn restore_backup_zip(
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

/// 启动时清理未被当前快照引用的附件文件（取消编辑、删任务、恢复备份后的残留）。
#[tauri::command]
fn attachment_cleanup(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    snapshot: Value,
) -> Result<u64, String> {
    require_caller(&window, &account_id)?;
    let dir = db.attachment_dir(&account_id);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(0);
    };
    let mut refs = HashSet::new();
    collect_attachment_refs(&snapshot, &mut refs);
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

/// 前端启动时调用：把三张表拼回一份快照
#[tauri::command]
fn db_load(    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
) -> Result<Value, String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let conn = handle.lock().map_err(|e| e.to_string())?;
    init_db(&conn).map_err(|e| e.to_string())?;

    let mut slots: Vec<Value> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT data FROM slots ORDER BY sort")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            slots.push(serde_json::from_str(&row.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?);
        }
    }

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
        .unwrap_or_else(|| json!({ "active": null, "stack": [], "sessionSeq": 0, "tasks": [] }));

    Ok(json!({
        "slots": slots,
        "tasks": runtime.get("tasks").cloned().unwrap_or_else(|| json!([])),
        "segments": segments,
        "active": runtime.get("active").cloned().unwrap_or(Value::Null),
        "stack": runtime.get("stack").cloned().unwrap_or_else(|| json!([])),
        "sessionSeq": runtime.get("sessionSeq").cloned().unwrap_or(json!(0)),
    }))
}

/// 只读查询某个时间范围内的片段：报表/历史页不必把全部记录搬进前端。
#[tauri::command]
fn db_segments_range(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    start_ms: i64,
    end_ms: i64,
) -> Result<Value, String> {
    require_caller(&window, &account_id)?;
    let handle = db.get(&account_id)?;
    let conn = handle.lock().map_err(|e| e.to_string())?;
    init_db(&conn).map_err(|e| e.to_string())?;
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

/// 每次状态变化后调用：方块整表替换，片段按 id 增量写入，运行现场单独存一行。
/// Tauri 自动把前端传的 camelCase `deletedSegmentIds` 映射到 `deleted_segment_ids`。
#[tauri::command]
fn db_save(
    window: tauri::WebviewWindow,
    db: State<'_, DbRegistry>,
    account_id: String,
    snapshot: Value,
    deleted_segment_ids: Vec<String>,
) -> Result<(), String> {
    require_caller(&window, &account_id)?;
    let s = snapshot;
    let handle = db.get(&account_id)?;
    let mut conn = handle.lock().map_err(|e| e.to_string())?;
    init_db(&conn).map_err(|e| e.to_string())?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;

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
        for seg in segs {
            let ai = seg.get("aiMeta").filter(|v| !v.is_null()).map(Value::to_string);
            let attachments = seg
                .get("attachments")
                .filter(|v| !v.is_null())
                .map(Value::to_string)
                .unwrap_or_else(|| "[]".to_string());
            tx.execute(
                "INSERT INTO segments (id, start_ms, end_ms, slot_id, slot_name, item_name, session_id, note, note_at, ai_meta, attachments)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                 ON CONFLICT(id) DO UPDATE SET
                    start_ms = excluded.start_ms, end_ms = excluded.end_ms,
                    slot_id = excluded.slot_id, slot_name = excluded.slot_name,
                    item_name = excluded.item_name, session_id = excluded.session_id,
                    note = excluded.note, note_at = excluded.note_at,
                    ai_meta = excluded.ai_meta,
                    attachments = excluded.attachments",
                params![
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
                ],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    for id in &deleted_segment_ids {
        tx.execute("DELETE FROM segments WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
    }

    let runtime = json!({
        "active": s.get("active").cloned().unwrap_or(Value::Null),
        "stack": s.get("stack").cloned().unwrap_or_else(|| json!([])),
        "sessionSeq": s.get("sessionSeq").cloned().unwrap_or(json!(0)),
        "tasks": s.get("tasks").cloned().unwrap_or_else(|| json!([])),
    });
    tx.execute(
        "INSERT INTO runtime_state (id, data) VALUES (1, ?1)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data",
        params![runtime.to_string()],
    )
    .map_err(|e| e.to_string())?;

    tx.commit().map_err(|e| e.to_string())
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
    init_db(&conn).map_err(|e| e.to_string())?;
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
    init_db(&conn).map_err(|e| e.to_string())?;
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
fn app_usage(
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
fn app_timeline(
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let auth = Arc::new(Auth::open(&dir)?);
            app.manage(DbRegistry::new(dir.clone()));
            app.manage(auth);
            app.manage(CompanionRegistry::new());
            app.manage(Arc::new(AppFocus::new()));

            // 托盘：左键显示/隐藏主窗，右键菜单（迷你条 / 退出）
            let toggle_main = MenuItem::with_id(app, "toggle-main", "显示 / 隐藏主窗口", true, None::<&str>)?;
            let mini_item = MenuItem::with_id(app, "toggle-mini", "迷你条", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出 TimeStack", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &toggle_main,
                    &PredefinedMenuItem::separator(app)?,
                    &mini_item,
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
                        let _ = toggle_mini(app.clone());
                    }
                    "quit" => app.exit(0),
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

            // 全局快捷键：与其他软件冲突导致注册失败时只打日志，不影响启动
            for s in ["ctrl+alt+t", "ctrl+alt+m", "ctrl+alt+s"] {
                if let Err(e) = app.global_shortcut().register(s) {
                    eprintln!("全局快捷键 {s} 注册失败：{e}");
                }
            }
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
            db_load, db_save, db_path, idle_ms, toggle_mini, show_main, export_text_file,
            db_segments_range,
            attachment_save, attachment_read, attachment_delete, export_backup_zip, restore_backup_zip, attachment_cleanup,
            companion_start, companion_stop, companion_state, companion_appusage, companion_remind, companion_clients, companion_peers, jira_sync,
            window_account, auth_needs_setup, auth_setup_owner, auth_login, auth_me,
            auth_logout, auth_list_accounts, account_create, account_pair_code,
            account_delete, accounts_bootstrap,
            settings_load, settings_save,
            appfocus_set, app_usage, app_timeline
        ])
        // 全局快捷键：T 显隐主窗、M 迷你条由 Rust 直接收（纯窗口操作）；
        // S（停止当前计时）要动状态机，转发事件给前端处理——主窗隐藏时也有效
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        match shortcut.into_string().as_str() {
                            "ctrl+alt+t" => toggle_main_window(app),
                            "ctrl+alt+m" => {
                                let _ = toggle_mini(app.clone());
                            }
                            "ctrl+alt+s" => {
                                let _ = app.emit("quick-stop", ());
                            }
                            _ => {}
                        }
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
