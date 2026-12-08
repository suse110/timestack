//! 手机外屏服务：局域网内的 HTTP（供手机浏览器打开页面）+ WebSocket（实时状态推送与轻量指令）。
//! 每个账号一套独立实例：独立端口、独立客户端集合、独立最新状态。
//! 桌面是唯一数据源：手机页面的所有变更都只发指令，由对应账号的桌面窗口执行。
//! 手机必须先用一次性配对码换长期 token；HTTP `/api/me` 与 WS 都校验 token。

use crate::auth::Auth;
use crate::{safe_file_name, DbRegistry};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::{Emitter, Manager};
use tungstenite::{Message, WebSocket};

pub(crate) struct ClientHandle {
    tx: mpsc::Sender<String>,
    ip: String,
}
type ClientMap = Arc<Mutex<HashMap<u64, ClientHandle>>>;

/// 毫秒级 unix 时间戳（排查链路延迟用）
fn chrono_like_now() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 一个账号的外屏实例
pub struct Companion {
    pub account_id: String,
    /// 该账号的桌面窗口 label：主人是 main，家人是 acct-<id>
    pub window_label: String,
    pub shutdown: Arc<AtomicBool>,
    pub port: AtomicU16,
    pub clients: ClientMap,
    /// 主状态（面板/今日/统计）——新连接必须先收到它
    pub latest: Arc<Mutex<String>>,
    /// 辅助快照（程序使用等低频推送），不能占用 latest，否则新连接可能只拿到它
    pub latest_aux: Arc<Mutex<String>>,
}

impl Companion {
    fn new(account_id: &str, window_label: &str) -> Self {
        Self {
            account_id: account_id.to_string(),
            window_label: window_label.to_string(),
            shutdown: Arc::new(AtomicBool::new(false)),
            port: AtomicU16::new(0),
            clients: Arc::new(Mutex::new(HashMap::new())),
            latest: Arc::new(Mutex::new(String::new())),
            latest_aux: Arc::new(Mutex::new(String::new())),
        }
    }
}

/// 按账号管理外屏实例
pub struct CompanionRegistry {
    instances: Mutex<HashMap<String, Arc<Companion>>>,
}

impl CompanionRegistry {
    pub fn new() -> Self {
        Self {
            instances: Mutex::new(HashMap::new()),
        }
    }

    fn get(&self, account_id: &str, window_label: &str) -> Arc<Companion> {
        let mut map = self.instances.lock().unwrap();
        map.entry(account_id.to_string())
            .or_insert_with(|| Arc::new(Companion::new(account_id, window_label)))
            .clone()
    }

    fn find(&self, account_id: &str) -> Option<Arc<Companion>> {
        self.instances.lock().ok()?.get(account_id).cloned()
    }
}

/// 通过连 UDP 的方式探测本机在局域网里的出口 IP（不真正发包）
fn lan_ip() -> Option<String> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("8.8.8.8:80").ok()?;
    s.local_addr().ok().map(|a| a.ip().to_string())
}

pub fn url_for(port: u16) -> String {
    match lan_ip() {
        Some(ip) => format!("http://{ip}:{port}"),
        None => format!("http://127.0.0.1:{port}"),
    }
}

fn serve_html(mut stream: impl std::io::Write) {
    let html = include_str!("../companion.html");
    let body = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{}",
        html.len(),
        html
    );
    let _ = stream.write_all(body.as_bytes());
    let _ = stream.flush();
}

fn respond(stream: &mut TcpStream, status: &str, content_type: &str, body: &str) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body.as_bytes());
    let _ = stream.flush();
}

fn respond_json(stream: &mut TcpStream, status: &str, body: Value) {
    respond(stream, status, "application/json", &body.to_string());
}

fn respond_bytes(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: private, max-age=3600\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn image_mime(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "webp" => "image/webp",
        "jpg" | "jpeg" => "image/jpeg",
        _ => "application/octet-stream",
    }
}

/// 读完整请求头 + body（用克隆句柄，原流留给响应）。/ws 不能走这里。
fn read_http_request(stream: &TcpStream) -> (String, Vec<u8>) {
    let Ok(clone) = stream.try_clone() else {
        return (String::new(), Vec::new());
    };
    let mut reader = BufReader::new(clone);
    let mut head = String::new();
    let mut content_length = 0usize;
    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if line == "\r\n" || line == "\n" {
            break;
        }
        if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            content_length = v.trim().parse().unwrap_or(0);
        }
        head.push_str(&line);
    }
    let mut body = vec![0u8; content_length.min(1_000_000)];
    if content_length > 0 {
        let _ = reader.read_exact(&mut body);
    }
    (head, body)
}

fn header_value(headers: &str, name: &str) -> String {
    let prefix = format!("{}:", name.to_ascii_lowercase());
    for line in headers.lines() {
        let lower = line.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix(&prefix) {
            let start = line.len() - v.len();
            return line[start..].trim().to_string();
        }
    }
    String::new()
}

fn bearer_token(headers: &str) -> String {
    let v = header_value(headers, "authorization");
    v.strip_prefix("Bearer ").unwrap_or("").trim().to_string()
}

fn query_param(query: &str, key: &str) -> String {
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            return v.to_string();
        }
    }
    String::new()
}

/// 客户端集合变化后把当前连接数/IP 广播给该账号的桌面窗口（设置页显示手机连接状态）
fn notify_clients_changed(app: &tauri::AppHandle, inst: &Companion) {
    let peers = peer_list(inst);
    let payload = json!({ "count": peers.len(), "peers": peers });
    let _ = app.emit_to(inst.window_label.as_str(), "companion-clients", payload);
}

/// 当前连接的手机 IP：去重、排序（同一手机多个标签页只算一台）
fn peer_list(inst: &Companion) -> Vec<String> {
    let mut peers: Vec<String> = inst
        .clients
        .lock()
        .map(|c| c.values().map(|h| h.ip.clone()).filter(|ip| !ip.is_empty()).collect())
        .unwrap_or_default();
    peers.sort();
    peers.dedup();
    peers
}

fn emit_to_window(app: &tauri::AppHandle, inst: &Companion, event: &str, payload: impl serde::Serialize + Clone) {
    let _ = app.emit_to(inst.window_label.as_str(), event, payload);
}

/// 单个手机连接：用 peek 非消费式窥探请求行路由；
/// /ws 必须把原始流交给 tungstenite::accept 让它自己读握手——若先用 BufReader
/// 把请求头读走再 accept，accept 会等一段已被缓存消费的请求而超时（手机表现为无限重连）
fn handle_stream(
    stream: TcpStream,
    inst: Arc<Companion>,
    auth: Arc<Auth>,
    app: tauri::AppHandle,
) {
    let stream = stream;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut peek = [0u8; 2048];
    let mut n = 0usize;
    // 等请求行（含 \n）到达为止；peek 不消费字节
    for _ in 0..50 {
        match stream.peek(&mut peek) {
            Ok(k) if k > n => {
                n = k;
                if peek[..k].iter().any(|&b| b == b'\n') {
                    break;
                }
            }
            Ok(_) => {}
            Err(_) => return,
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let first = String::from_utf8_lossy(&peek[..n]);
    let request_line = first.lines().next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("GET");
    let target = parts.next().unwrap_or("/");
    let (path, query) = target.split_once('?').unwrap_or((target, ""));

    if path == "/ws" {
        let token = query_param(query, "token");
        let ok = auth
            .token_for_account(&token, &inst.account_id)
            .unwrap_or(false);
        if !ok {
            let (head, _) = read_http_request(&stream);
            let _ = head;
            let mut stream = stream;
            respond_json(
                &mut stream,
                "401 Unauthorized",
                json!({ "ok": false, "error": "登录已失效，请重新配对" }),
            );
            return;
        }
        let ws = match tungstenite::accept(stream) {
            Ok(w) => w,
            Err(_) => return,
        };
        ws_session(ws, inst, app);
        return;
    }

    // 非 WS：读完整请求（含 body），按路径处理
    let (headers, body) = read_http_request(&stream);
    let mut stream = stream;

    // 只预览配对码属于哪个账号，供手机确认页显示；不消费配对码
    if path == "/api/pair-info" && method == "POST" {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let code = parsed["code"].as_str().unwrap_or("");
        match auth.pair_code_account(code, &inst.account_id) {
            Ok(account) => respond_json(
                &mut stream,
                "200 OK",
                json!({ "ok": true, "name": account.display_name }),
            ),
            Err(e) => respond_json(&mut stream, "400 Bad Request", json!({ "ok": false, "error": e })),
        }
        return;
    }

    if path == "/api/pair" && method == "POST" {
        let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let code = parsed["code"].as_str().unwrap_or("");
        match auth.redeem_pair_code_for(code, &inst.account_id) {
            Ok(r) => respond_json(
                &mut stream,
                "200 OK",
                json!({
                    "ok": true,
                    "token": r.token,
                    "accountId": r.account.id,
                    "name": r.account.display_name,
                }),
            ),
            Err(e) => respond_json(&mut stream, "400 Bad Request", json!({ "ok": false, "error": e })),
        }
        return;
    }

    if path == "/api/attachment" && method == "GET" {
        let token = query_param(query, "token");
        if !auth
            .token_for_account(&token, &inst.account_id)
            .unwrap_or(false)
        {
            respond_json(
                &mut stream,
                "401 Unauthorized",
                json!({ "ok": false, "error": "登录已失效，请重新配对" }),
            );
            return;
        }
        let file = query_param(query, "file");
        if !safe_file_name(&file) {
            respond_json(&mut stream, "404 Not Found", json!({ "ok": false }));
            return;
        }
        let db = app.state::<DbRegistry>();
        let path = db.attachment_dir(&inst.account_id).join(&file);
        match std::fs::read(&path) {
            Ok(bytes) => respond_bytes(&mut stream, "200 OK", image_mime(&file), &bytes),
            Err(_) => respond_json(&mut stream, "404 Not Found", json!({ "ok": false })),
        }
        return;
    }

    if path == "/api/me" {
        let token = bearer_token(&headers);
        match auth.session_account(&token) {
            Ok(Some(account)) if account.id == inst.account_id => respond_json(
                &mut stream,
                "200 OK",
                json!({
                    "ok": true,
                    "accountId": account.id,
                    "name": account.display_name,
                    "owner": account.is_owner,
                }),
            ),
            _ => respond_json(
                &mut stream,
                "401 Unauthorized",
                json!({ "ok": false, "error": "登录已失效，请重新配对" }),
            ),
        }
        return;
    }

    if path == "/api/logout" && method == "POST" {
        let token = bearer_token(&headers);
        let _ = auth.logout(&token);
        respond_json(&mut stream, "200 OK", json!({ "ok": true }));
        return;
    }

    // 其余路径：排干请求头后回页面（带着未读的请求数据关连接，Windows 会发 RST，
    // 把客户端已收到的响应也吞掉——表现为页面空白）
    serve_html(stream);
}

/// 一个已建立的 WebSocket 会话：注册到广播列表，转发最新状态，接收轻量指令
fn ws_session(mut ws: WebSocket<TcpStream>, inst: Arc<Companion>, app: tauri::AppHandle) {
    // 50ms 轮询：广播与指令的回显延迟从「最多 1s」降到 <100ms（轮询 20 次/秒，开销可忽）
    let _ = ws.get_ref().set_read_timeout(Some(Duration::from_millis(50)));
    let id = {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        NEXT_ID.fetch_add(1, Ordering::Relaxed)
    };
    let (tx, rx) = mpsc::channel::<String>();
    let ip = ws
        .get_ref()
        .peer_addr()
        .map(|a| a.ip().to_string())
        .unwrap_or_default();
    let ip = ip.strip_prefix("::ffff:").unwrap_or(&ip).to_string();
    inst.clients.lock().unwrap().insert(id, ClientHandle { tx, ip });
    notify_clients_changed(&app, &inst);
    let mut last_ping = std::time::Instant::now();

    // 连接建立即推最新状态（主状态在前，辅助快照在后）
    if let Ok(latest) = inst.latest.lock() {
        if !latest.is_empty() {
            let _ = ws.send(Message::text(latest.clone()));
        }
    }
    if let Ok(aux) = inst.latest_aux.lock() {
        if !aux.is_empty() {
            let _ = ws.send(Message::text(aux.clone()));
        }
    }

    loop {
        if inst.shutdown.load(Ordering::Relaxed) {
            break;
        }
        // 空闲心跳：移动网络/NAT 会掐掉长时间无流量的连接，每 25s 发 ping 保活
        if last_ping.elapsed() > Duration::from_secs(25) {
            if ws.send(Message::Ping("".into())).is_err() {
                break;
            }
            last_ping = std::time::Instant::now();
        }
        // 广播队列里有待发状态就发
        match rx.try_recv() {
            Ok(msg) => {
                if ws.send(Message::text(msg)).is_err() {
                    break;
                }
                continue;
            }
            Err(mpsc::TryRecvError::Disconnected) => break,
            Err(mpsc::TryRecvError::Empty) => {}
        }
        // 读指令（1s 超时视为空转）
        match ws.read() {
            Ok(Message::Text(t)) => {
                let t = t.to_string();
                if t.contains("\"stop\"") {
                    // 手机上的停止按钮：转成事件，由该账号的桌面窗口状态机执行
                    emit_to_window(&app, &inst, "companion-stop", ());
                } else if let Ok(v) = serde_json::from_str::<serde_json::Value>(&t) {
                    if v["type"] == "resume" {
                        if let Some(slot) = v["slotId"].as_str() {
                            eprintln!("[companion] resume recv at {}", chrono_like_now());
                            emit_to_window(&app, &inst, "companion-resume", slot.to_string());
                        }
                    } else if v["type"] == "tap" {
                        // 手机点方块 = 桌面同一条 tapSlot 路径
                        if let Some(slot) = v["slotId"].as_str() {
                            eprintln!("[companion] tap recv at {}", chrono_like_now());
                            emit_to_window(&app, &inst, "companion-tap", slot.to_string());
                        }
                    } else if v["type"] == "tapItem" {
                        // 手机点拆分小方块：先定位滚轮子项再 tap
                        let (slot, item) = (v["slotId"].as_str(), v["itemId"].as_str());
                        if let (Some(slot), Some(item)) = (slot, item) {
                            emit_to_window(
                                &app,
                                &inst,
                                "companion-tap-item",
                                json!({ "slotId": slot, "itemId": item }),
                            );
                        }
                    } else if v["type"] == "browse" {
                        // 手机上下滑 = 桌面滚轮切子项
                        if let Some(slot) = v["slotId"].as_str() {
                            let delta = v["delta"].as_i64().unwrap_or(0);
                            if delta == 1 || delta == -1 {
                                emit_to_window(
                                    &app,
                                    &inst,
                                    "companion-browse",
                                    json!({ "slotId": slot, "delta": delta }),
                                );
                            }
                        }
                    } else if v["type"] == "tapTask" {
                        // 手机任务列表：开始/停止任务
                        if let Some(task) = v["taskId"].as_str() {
                            emit_to_window(
                                &app,
                                &inst,
                                "companion-tap-task",
                                json!({ "taskId": task }),
                            );
                        }
                    } else if v["type"] == "doneTask" {
                        // 手机任务列表：完成任务
                        if let Some(task) = v["taskId"].as_str() {
                            emit_to_window(
                                &app,
                                &inst,
                                "companion-done-task",
                                json!({ "taskId": task }),
                            );
                        }
                    } else if v["type"] == "moveSlot" {
                        // 手机长按菜单：前移/后移一位
                        if let Some(slot) = v["slotId"].as_str() {
                            let delta = v["delta"].as_i64().unwrap_or(0);
                            if delta == 1 || delta == -1 {
                                emit_to_window(
                                    &app,
                                    &inst,
                                    "companion-move-slot",
                                    json!({ "slotId": slot, "delta": delta }),
                                );
                            }
                        }
                    } else if v["type"] == "deleteSlot" {
                        // 手机长按菜单：删除方块（App 层仍有「至少保留 2 个」保护）
                        if let Some(slot) = v["slotId"].as_str() {
                            emit_to_window(
                                &app,
                                &inst,
                                "companion-delete-slot",
                                json!({ "slotId": slot }),
                            );
                        }
                    } else if v["type"] == "updateSlot" {
                        // 手机编辑方块：改名 / 配色 / 子项 / 拆分方式
                        if let (Some(slot), Some(name)) = (v["slotId"].as_str(), v["name"].as_str()) {
                            let name = name.trim();
                            if !slot.is_empty() && !name.is_empty() && name.len() <= 40 {
                                emit_to_window(&app, &inst, "companion-update-slot", v.clone());
                            }
                        }
                    } else if v["type"] == "addItemToSlot" {
                        // 手机长按菜单：快速新增一条子项
                        let (slot, text) = (v["slotId"].as_str(), v["text"].as_str());
                        if let (Some(slot), Some(text)) = (slot, text) {
                            let text = text.trim();
                            if !text.is_empty() && text.len() <= 2000 {
                                emit_to_window(
                                    &app,
                                    &inst,
                                    "companion-add-item-to-slot",
                                    json!({ "slotId": slot, "text": text }),
                                );
                            }
                        }
                    } else if v["type"] == "clearStack" {
                        // 手机长按菜单：收工并清空挂起栈
                        if let Some(slot) = v["slotId"].as_str() {
                            emit_to_window(
                                &app,
                                &inst,
                                "companion-clear-stack",
                                json!({ "slotId": slot }),
                            );
                        }
                    } else if v["type"] == "removeStack" {
                        // 手机结束挂起任务：优先按 sessionId 精确移除，没有时回退到方块
                        if let Some(slot) = v["slotId"].as_str() {
                            emit_to_window(
                                &app,
                                &inst,
                                "companion-remove-stack",
                                json!({ "slotId": slot, "sessionId": v["sessionId"].as_str().unwrap_or("") }),
                            );
                        }
                    } else if v["type"] == "startBackfill" {
                        // 手机长按菜单：开始并提前补记时间
                        if let Some(slot) = v["slotId"].as_str() {
                            emit_to_window(
                                &app,
                                &inst,
                                "companion-start-backfill",
                                json!({ "slotId": slot, "minutes": v["minutes"].as_i64().unwrap_or(0) }),
                            );
                        }
                    } else if v["type"] == "backfillActive" {
                        // 手机长按菜单：调整当前计时开始时间
                        emit_to_window(
                            &app,
                            &inst,
                            "companion-backfill-active",
                            json!({ "minutes": v["minutes"].as_i64().unwrap_or(0) }),
                        );
                    } else if v["type"] == "discardActive" {
                        // 手机长按菜单：丢弃本次误触记录
                        emit_to_window(&app, &inst, "companion-discard-active", ());
                    } else if v["type"] == "setSetting" {
                        // 手机设置页：只放行白名单键，避免任意键写入
                        let key = v["key"].as_str().unwrap_or("");
                        if key == "theme" || key == "sound" || key == "enabledTemplates" || key.starts_with("companion.") {
                            emit_to_window(
                                &app,
                                &inst,
                                "companion-setting",
                                json!({ "key": key, "value": v["value"] }),
                            );
                        }
                    } else if v["type"] == "note" {
                        // 手机右滑备注：写入该方块当前段或最近一段（App 层定位）
                        // segId 可选：长按子项菜单里指定某一段时带过来，避免写到别的子项
                        let (slot, text) = (v["slotId"].as_str(), v["text"].as_str());
                        if let (Some(slot), Some(text)) = (slot, text) {
                            let text = text.trim();
                            if !text.is_empty() && text.len() <= 2000 {
                                let seg = v["segId"].as_str().unwrap_or("");
                                emit_to_window(
                                    &app,
                                    &inst,
                                    "companion-note",
                                    json!({ "slotId": slot, "segId": seg, "text": text }),
                                );
                            }
                        }
                    } else if v["type"] == "addItem" {
                        // 手机外屏加任务：把原始文本转给桌面解析（编号按桌面当前顺序，不会过期）
                        if let Some(text) = v["text"].as_str() {
                            let text = text.trim();
                            if !text.is_empty() && text.len() <= 2000 {
                                emit_to_window(
                                    &app,
                                    &inst,
                                    "companion-add-item",
                                    json!({ "text": text }),
                                );
                            }
                        }
                    } else if v["type"] == "saveTemplate" {
                        // 手机编辑模板：保存为用户模板并自动启用
                        if let (Some(name), Some(slots)) = (v["name"].as_str(), v["slots"].as_array()) {
                            let name = name.trim();
                            if !name.is_empty() && name.len() <= 60 && slots.len() <= 60 {
                                emit_to_window(
                                    &app,
                                    &inst,
                                    "companion-save-template",
                                    json!({ "name": name, "slots": slots }),
                                );
                            }
                        }
                    } else if v["type"] == "saveCurrentTemplate" {
                        // 手机：把桌面当前面板存成模板
                        if let Some(name) = v["name"].as_str() {
                            let name = name.trim();
                            if !name.is_empty() && name.len() <= 60 {
                                emit_to_window(
                                    &app,
                                    &inst,
                                    "companion-save-current-template",
                                    json!({ "name": name }),
                                );
                            }
                        }
                    } else if v["type"] == "deleteTemplate" {
                        // 手机：删除用户模板（内置模板不会被删）
                        if let Some(name) = v["name"].as_str() {
                            let name = name.trim();
                            if !name.is_empty() && name.len() <= 60 {
                                emit_to_window(
                                    &app,
                                    &inst,
                                    "companion-delete-template",
                                    json!({ "name": name }),
                                );
                            }
                        }
                    } else if v["type"] == "addSlot" {
                        // 手机长按空白处新增方块
                        if let Some(name) = v["name"].as_str() {
                            let name = name.trim();
                            if !name.is_empty() && name.len() <= 40 {
                                emit_to_window(&app, &inst, "companion-add-slot", v.clone());
                            }
                        }
                    } else if v["type"] == "template" {
                        // 手机设置页：模板切换（App 层校验名字在启用列表内）
                        if let Some(name) = v["name"].as_str() {
                            emit_to_window(&app, &inst, "companion-template", name.to_string());
                        }
                    }
                }
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(e))
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => break,
        }
    }
    inst.clients.lock().unwrap().remove(&id);
    notify_clients_changed(&app, &inst);
    let _ = ws.close(None);
}

/// 启动某个账号的 HTTP+WS 监听（端口被占时从 port 起顺延尝试 10 个），返回外屏地址
pub fn start(
    app: tauri::AppHandle,
    auth: Arc<Auth>,
    registry: &CompanionRegistry,
    account_id: &str,
    window_label: &str,
    port: u16,
) -> Result<String, String> {
    let inst = registry.get(account_id, window_label);
    let p = inst.port.load(Ordering::Relaxed);
    if p != 0 && !inst.shutdown.load(Ordering::Relaxed) {
        return Ok(url_for(p)); // 已在运行
    }
    inst.shutdown.store(false, Ordering::Relaxed);

    let inst2 = inst.clone();
    let running_flag = Arc::new(AtomicBool::new(false));
    let running_in_thread = running_flag.clone();
    let port_out = Arc::new(AtomicU16::new(0));
    let port_in_thread = port_out.clone();

    std::thread::spawn(move || {
        let mut listener = None;
        let mut used = port;
        for p in port..port.saturating_add(10) {
            match TcpListener::bind(("0.0.0.0", p)) {
                Ok(l) => {
                    listener = Some(l);
                    used = p;
                    break;
                }
                Err(_) => continue,
            }
        }
        let listener = match listener {
            Some(l) => l,
            None => {
                eprintln!("外屏服务启动失败：{port} 起连续 10 个端口都被占用");
                return;
            }
        };
        let _ = listener.set_nonblocking(true);
        port_in_thread.store(used, Ordering::Relaxed);
        running_in_thread.store(true, Ordering::Relaxed);
        loop {
            if inst2.shutdown.load(Ordering::Relaxed) {
                break;
            }
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    // 小帧立即发：WS 广播/指令都是小包，Nagle 攒包会多出几百毫秒延迟
                    let _ = stream.set_nodelay(true);
                    let inst = inst2.clone();
                    let auth = auth.clone();
                    let app = app.clone();
                    std::thread::spawn(move || {
                        handle_stream(stream, inst, auth, app);
                    });
                }
                Err(_) => std::thread::sleep(Duration::from_millis(200)),
            }
        }
        running_in_thread.store(false, Ordering::Relaxed);
        inst2.clients.lock().unwrap().clear();
    });

    // 等监听线程挑好端口再返回地址
    for _ in 0..50 {
        if running_flag.load(Ordering::Relaxed) {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let p = port_out.load(Ordering::Relaxed);
    if p == 0 {
        return Err("外屏服务启动失败：端口都被占用".into());
    }
    inst.port.store(p, Ordering::Relaxed);
    Ok(url_for(p))
}

pub fn stop(registry: &CompanionRegistry, account_id: &str) {
    if let Some(inst) = registry.find(account_id) {
        inst.shutdown.store(true, Ordering::Relaxed);
        inst.port.store(0, Ordering::Relaxed);
        inst.clients.lock().unwrap().clear();
        inst.latest.lock().unwrap().clear();
        inst.latest_aux.lock().unwrap().clear();
    }
}

/// 保存最新状态并推给该账号所有已连接的手机
pub fn broadcast(registry: &CompanionRegistry, account_id: &str, payload: String) -> Result<(), String> {
    let Some(inst) = registry.find(account_id) else {
        return Ok(());
    };
    *inst.latest.lock().map_err(|e| e.to_string())? = payload.clone();
    fanout(&inst, payload);
    Ok(())
}

/// 辅助快照（程序使用等低频数据）：只进 aux 槽，绝不覆盖主状态
pub fn broadcast_aux(registry: &CompanionRegistry, account_id: &str, payload: String) -> Result<(), String> {
    let Some(inst) = registry.find(account_id) else {
        return Ok(());
    };
    *inst.latest_aux.lock().map_err(|e| e.to_string())? = payload.clone();
    fanout(&inst, payload);
    Ok(())
}

/// 一次性推送：只发给当前在线的手机，不写入 latest/aux，避免新连接收到过期提醒
pub fn broadcast_once(registry: &CompanionRegistry, account_id: &str, payload: String) -> Result<(), String> {
    let Some(inst) = registry.find(account_id) else {
        return Ok(());
    };
    fanout(&inst, payload);
    Ok(())
}

/// 某个账号当前在线的手机 IP（去重、排序）
pub fn clients_peers(registry: &CompanionRegistry, account_id: &str) -> Vec<String> {
    registry
        .find(account_id)
        .map(|inst| peer_list(&inst))
        .unwrap_or_default()
}

fn fanout(inst: &Companion, payload: String) {
    let clients = match inst.clients.lock() {
        Ok(c) => c,
        Err(_) => return,
    };
    for h in clients.values() {
        let _ = h.tx.send(payload.clone()); // 没人收就丢，不阻塞命令
    }
}
