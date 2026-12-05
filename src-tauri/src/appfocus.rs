//! 前台程序使用记录：轮询 GetForegroundWindow，心跳合并写库（思路参考 ActivityWatch 的 aw-watcher-window）。
//! 离座（GetLastInputInfo 超阈值，与前端空闲检测同一口径）期间的事件打 afk 标记，统计时排除。
//! 只在 Windows 上采集；Tauri 命令壳在 lib.rs。

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use rusqlite::Connection;
#[cfg(windows)]
use tauri::Manager;

#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{CloseHandle, HWND},
    System::SystemInformation::GetTickCount,
    System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION},
    UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
    UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId},
};

/// 全局配置与当前未闭合事件
pub struct AppFocus {
    pub enabled: AtomicBool,
    pub poll_ms: AtomicU32,
    pub idle_ms: AtomicU32,
    pub record_titles: AtomicBool,
    pending: Mutex<Option<Pending>>,
}

struct Pending {
    row_id: i64,
    app: String,
    title: String,
    afk: bool,
    end: i64,
}

impl AppFocus {
    pub fn new() -> Self {
        Self {
            enabled: AtomicBool::new(false),
            poll_ms: AtomicU32::new(2000),
            idle_ms: AtomicU32::new(180_000),
            record_titles: AtomicBool::new(true),
            pending: Mutex::new(None),
        }
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn flush_update(conn: &Connection, pend: &Pending, end: i64) {
    let _ = conn.execute(
        "UPDATE app_events SET end_ms = ?1 WHERE id = ?2",
        rusqlite::params![end, pend.row_id],
    );
}

fn insert(conn: &Connection, now: i64, app: &str, title: &str, afk: bool) -> i64 {
    let _ = conn.execute(
        "INSERT INTO app_events (start_ms, end_ms, app, title, afk) VALUES (?1, ?1, ?2, ?3, ?4)",
        rusqlite::params![now, app, title, afk as i64],
    );
    conn.last_insert_rowid()
}

/// 心跳合并：同一程序+标题+离座状态、间隔不超过 15s → 延长 end；否则闭合旧段、开新段。
/// 系统睡眠/锁屏（拿不到前台窗口）会自然产生断段。
fn tick(conn: &Connection, shared: &AppFocus, cur: Option<(String, String, bool)>) {
    let now = now_ms();
    let Ok(mut p) = shared.pending.lock() else { return };
    match (p.as_mut(), cur) {
        (Some(pend), Some((app, title, afk))) => {
            if pend.app == app && pend.title == title && pend.afk == afk && now - pend.end <= 15_000 {
                pend.end = now;
                flush_update(conn, pend, now);
            } else {
                flush_update(conn, pend, now);
                let id = insert(conn, now, &app, &title, afk);
                *p = Some(Pending { row_id: id, app, title, afk, end: now });
            }
        }
        (None, Some((app, title, afk))) => {
            let id = insert(conn, now, &app, &title, afk);
            *p = Some(Pending { row_id: id, app, title, afk, end: now });
        }
        (Some(pend), None) => {
            flush_update(conn, pend, now);
            *p = None;
        }
        (None, None) => {}
    }
}

#[cfg(windows)]
fn last_input_ago_ms() -> u64 {
    unsafe {
        let mut info: LASTINPUTINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<LASTINPUTINFO>() as u32;
        if GetLastInputInfo(&mut info) == 0 {
            return 0;
        }
        GetTickCount().wrapping_sub(info.dwTime) as u64
    }
}

/// 当前前台窗口：程序名（exe 文件名）、窗口标题（可关）、是否离座
#[cfg(windows)]
fn current_window(record_titles: bool, idle_threshold_ms: u64) -> Option<(String, String, bool)> {
    unsafe {
        let hwnd: HWND = GetForegroundWindow();
        if hwnd.is_null() {
            return None;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let mut app = "unknown".to_string();
        if pid != 0 {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if !handle.is_null() {
                let mut buf = [0u16; 512];
                let mut len = buf.len() as u32;
                if QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len) != 0 {
                    let full = String::from_utf16_lossy(&buf[..len as usize]);
                    app = full
                        .rsplit(|c| c == '\\' || c == '/')
                        .next()
                        .unwrap_or("unknown")
                        .to_string();
                }
                CloseHandle(handle);
            }
        }
        let title = if record_titles {
            let mut tbuf = [0u16; 512];
            let n = GetWindowTextW(hwnd, tbuf.as_mut_ptr(), tbuf.len() as i32);
            if n > 0 {
                String::from_utf16_lossy(&tbuf[..n as usize])
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        let afk = last_input_ago_ms() >= idle_threshold_ms.max(1);
        Some((app, title, afk))
    }
}

/// Windows 采集线程：每 poll_ms 轮询一次，直到 enabled 被关掉；退出前闭合未完段
pub fn start(app: tauri::AppHandle, shared: Arc<AppFocus>) {
    #[cfg(windows)]
    std::thread::spawn(move || loop {
        if !shared.enabled.load(Ordering::Relaxed) {
            break;
        }
        if let Some(reg) = app.try_state::<crate::DbRegistry>() {
            if let Ok(handle) = reg.get("owner") {
                let cur = current_window(
                    shared.record_titles.load(Ordering::Relaxed),
                    shared.idle_ms.load(Ordering::Relaxed) as u64,
                );
                if let Ok(conn) = handle.lock() {
                    tick(&conn, &shared, cur);
                }
            }
        }
        std::thread::sleep(Duration::from_millis(
            shared.poll_ms.load(Ordering::Relaxed).max(500) as u64,
        ));
    });
    #[cfg(not(windows))]
    let _ = (app, shared); // 非 Windows：暂不采集
}
