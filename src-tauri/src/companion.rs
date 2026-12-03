//! 手机外屏服务：局域网内的 HTTP（供手机浏览器打开页面）+ WebSocket（实时状态推送与轻量指令）。
//! 桌面是唯一数据源：手机页面的所有变更（停止/恢复）都只发指令，由桌面状态机执行。
//! Tauri 命令壳在 lib.rs（宏作用域限制），本模块只提供普通函数。

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::Emitter;
use tungstenite::{Message, WebSocket};

type ClientMap = Arc<Mutex<HashMap<u64, mpsc::Sender<String>>>>;

/// 毫秒级 unix 时间戳（排查链路延迟用）
fn chrono_like_now() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 全局共享：已连接的手机客户端与最新状态
pub struct Companion {
    pub shutdown: Arc<AtomicBool>,
    pub port: AtomicU16,
    pub clients: ClientMap,
    /// 主状态（面板/今日/统计）——新连接必须先收到它
    pub latest: Arc<Mutex<String>>,
    /// 辅助快照（程序使用等低频推送），不能占用 latest，否则新连接可能只拿到它
    pub latest_aux: Arc<Mutex<String>>,
}

impl Companion {
    pub fn new() -> Self {
        Self {
            shutdown: Arc::new(AtomicBool::new(false)),
            port: AtomicU16::new(0),
            clients: Arc::new(Mutex::new(HashMap::new())),
            latest: Arc::new(Mutex::new(String::new())),
            latest_aux: Arc::new(Mutex::new(String::new())),
        }
    }
}

/// 通过连 UDP 的方式探测本机在局域网里的出口 IP（不真正发包）
fn lan_ip() -> Option<String> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("8.8.8.8:80").ok()?;
    s.local_addr().ok().map(|a| a.ip().to_string())
}

fn url_for(port: u16) -> String {
    match lan_ip() {
        Some(ip) => format!("http://{ip}:{port}"),
        None => format!("http://127.0.0.1:{port}"),
    }
}

fn serve_html(mut stream: impl std::io::Write) {
    let html = include_str!("../companion.html");
    let body = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        html.len(),
        html
    );
    let _ = stream.write_all(body.as_bytes());
    let _ = stream.flush();
}

/// 客户端集合变化后把当前连接数广播给桌面主窗（设置页显示手机连接状态）
fn notify_clients_changed(app: &tauri::AppHandle, clients: &ClientMap) {
    let n = clients.lock().map(|c| c.len()).unwrap_or(0);
    let _ = app.emit("companion-clients", n);
}

/// 单个手机连接：用 peek 非消费式窥探请求行路由；
/// /ws 必须把原始流交给 tungstenite::accept 让它自己读握手——若先用 BufReader
/// 把请求头读走再 accept，accept 会等一段已被缓存消费的请求而超时（手机表现为无限重连）
fn handle_stream(
    stream: TcpStream,
    shutdown: Arc<AtomicBool>,
    clients: ClientMap,
    latest: Arc<Mutex<String>>,
    latest_aux: Arc<Mutex<String>>,
    next_id: &AtomicU64,
    app: &tauri::AppHandle,
) {
    let stream = stream;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut peek = [0u8; 512];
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
    let path = first.split_whitespace().nth(1).unwrap_or("/").to_string();
    if path.starts_with("/ws") {
        let ws = match tungstenite::accept(stream) {
            Ok(w) => w,
            Err(_) => return,
        };
        ws_session(ws, shutdown, clients, latest, latest_aux, next_id, app);
    } else {
        // 排干请求头再回响应——带着未读的请求数据关连接，Windows 会发 RST，
        // 把客户端已收到的响应也吞掉（表现为页面空白）；用克隆句柄读，原流留写
        let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
        if let Ok(clone) = stream.try_clone() {
            let mut reader = BufReader::new(clone);
            let mut line = String::new();
            while let Ok(k) = reader.read_line(&mut line) {
                if k == 0 || line.trim().is_empty() {
                    break;
                }
                line.clear();
            }
        }
        let _ = stream.set_read_timeout(None);
        serve_html(stream);
    }
}

/// 一个已建立的 WebSocket 会话：注册到广播列表，转发最新状态，接收轻量指令
fn ws_session(
    mut ws: WebSocket<TcpStream>,
    shutdown: Arc<AtomicBool>,
    clients: ClientMap,
    latest: Arc<Mutex<String>>,
    aux: Arc<Mutex<String>>,
    next_id: &AtomicU64,
    app: &tauri::AppHandle,
) {
    // 50ms 轮询：广播与指令的回显延迟从「最多 1s」降到 <100ms（轮询 20 次/秒，开销可忽）
    let _ = ws.get_ref().set_read_timeout(Some(Duration::from_millis(50)));
    let id = next_id.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel::<String>();
    clients.lock().unwrap().insert(id, tx);
    notify_clients_changed(app, &clients);
    let mut last_ping = std::time::Instant::now();

    // 连接建立即推最新状态（主状态在前，辅助快照在后）
    if let Ok(latest) = latest.lock() {
        if !latest.is_empty() {
            let _ = ws.send(Message::text(latest.clone()));
        }
    }
    if let Ok(aux) = aux.lock() {
        if !aux.is_empty() {
            let _ = ws.send(Message::text(aux.clone()));
        }
    }

    loop {
        if shutdown.load(Ordering::Relaxed) {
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
                    // 手机上的停止按钮：转成事件，由桌面主窗状态机执行
                    let _ = app.emit("quick-stop", ());
                } else if let Ok(v) = serde_json::from_str::<serde_json::Value>(&t) {
                    if v["type"] == "resume" {
                        if let Some(slot) = v["slotId"].as_str() {
                            eprintln!("[companion] resume recv at {}", chrono_like_now());
                            let _ = app.emit("companion-resume", slot.to_string());
                        }
                    } else if v["type"] == "tap" {
                        // 手机点方块 = 桌面同一条 tapSlot 路径
                        if let Some(slot) = v["slotId"].as_str() {
                            eprintln!("[companion] tap recv at {}", chrono_like_now());
                            let _ = app.emit("companion-tap", slot.to_string());
                        }
                    } else if v["type"] == "tapItem" {
                        // 手机点拆分小方块：先定位滚轮子项再 tap
                        let (slot, item) = (v["slotId"].as_str(), v["itemId"].as_str());
                        if let (Some(slot), Some(item)) = (slot, item) {
                            let _ = app.emit(
                                "companion-tap-item",
                                serde_json::json!({ "slotId": slot, "itemId": item }),
                            );
                        }
                    } else if v["type"] == "browse" {
                        // 手机上下滑 = 桌面滚轮切子项
                        if let Some(slot) = v["slotId"].as_str() {
                            let delta = v["delta"].as_i64().unwrap_or(0);
                            if delta == 1 || delta == -1 {
                                let _ = app.emit(
                                    "companion-browse",
                                    serde_json::json!({ "slotId": slot, "delta": delta }),
                                );
                            }
                        }
                    } else if v["type"] == "done" {
                        // 手机长按菜单「标记完成」
                        if let Some(slot) = v["slotId"].as_str() {
                            let _ = app.emit("companion-done", slot.to_string());
                        }
                    } else if v["type"] == "doneItem" {
                        // 手机长按拆分小方块：标记指定子项完成
                        let (slot, item) = (v["slotId"].as_str(), v["itemId"].as_str());
                        if let (Some(slot), Some(item)) = (slot, item) {
                            let _ = app.emit(
                                "companion-done-item",
                                serde_json::json!({ "slotId": slot, "itemId": item }),
                            );
                        }
                    } else if v["type"] == "moveSlot" {
                        // 手机长按菜单：前移/后移一位
                        if let Some(slot) = v["slotId"].as_str() {
                            let delta = v["delta"].as_i64().unwrap_or(0);
                            if delta == 1 || delta == -1 {
                                let _ = app.emit(
                                    "companion-move-slot",
                                    serde_json::json!({ "slotId": slot, "delta": delta }),
                                );
                            }
                        }
                    } else if v["type"] == "deleteSlot" {
                        // 手机长按菜单：删除方块（App 层仍有「至少保留 2 个」保护）
                        if let Some(slot) = v["slotId"].as_str() {
                            let _ = app.emit(
                                "companion-delete-slot",
                                serde_json::json!({ "slotId": slot }),
                            );
                        }
                    } else if v["type"] == "updateSlot" {
                        // 手机编辑方块：改名 / 配色 / 子项 / 拆分方式
                        if let (Some(slot), Some(name)) = (v["slotId"].as_str(), v["name"].as_str()) {
                            let name = name.trim();
                            if !slot.is_empty() && !name.is_empty() && name.len() <= 40 {
                                let _ = app.emit("companion-update-slot", v.clone());
                            }
                        }
                    } else if v["type"] == "addItemToSlot" {
                        // 手机长按菜单：快速新增一条子项
                        let (slot, text) = (v["slotId"].as_str(), v["text"].as_str());
                        if let (Some(slot), Some(text)) = (slot, text) {
                            let text = text.trim();
                            if !text.is_empty() && text.len() <= 2000 {
                                let _ = app.emit(
                                    "companion-add-item-to-slot",
                                    serde_json::json!({ "slotId": slot, "text": text }),
                                );
                            }
                        }
                    } else if v["type"] == "clearStack" {
                        // 手机长按菜单：收工并清空挂起栈
                        if let Some(slot) = v["slotId"].as_str() {
                            let _ = app.emit(
                                "companion-clear-stack",
                                serde_json::json!({ "slotId": slot }),
                            );
                        }
                    } else if v["type"] == "removeStack" {
                        // 手机长按菜单：从挂起栈移出
                        if let Some(slot) = v["slotId"].as_str() {
                            let _ = app.emit(
                                "companion-remove-stack",
                                serde_json::json!({ "slotId": slot }),
                            );
                        }
                    } else if v["type"] == "startBackfill" {
                        // 手机长按菜单：开始并提前补记时间
                        if let Some(slot) = v["slotId"].as_str() {
                            let _ = app.emit(
                                "companion-start-backfill",
                                serde_json::json!({ "slotId": slot }),
                            );
                        }
                    } else if v["type"] == "backfillActive" {
                        // 手机长按菜单：调整当前计时开始时间
                        let _ = app.emit("companion-backfill-active", ());
                    } else if v["type"] == "discardActive" {
                        // 手机长按菜单：丢弃本次误触记录
                        let _ = app.emit("companion-discard-active", ());
                    } else if v["type"] == "setSetting" {
                        // 手机设置页：只放行白名单键，避免任意键写入
                        let key = v["key"].as_str().unwrap_or("");
                        if key == "theme" || key == "sound" || key == "enabledTemplates" || key.starts_with("companion.") {
                            let _ = app.emit(
                                "companion-setting",
                                serde_json::json!({ "key": key, "value": v["value"] }),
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
                                let _ = app.emit(
                                    "companion-note",
                                    serde_json::json!({ "slotId": slot, "segId": seg, "text": text }),
                                );
                            }
                        }
                    } else if v["type"] == "addItem" {
                        // 手机外屏加任务：把原始文本转给桌面解析（编号按桌面当前顺序，不会过期）
                        if let Some(text) = v["text"].as_str() {
                            let text = text.trim();
                            if !text.is_empty() && text.len() <= 2000 {
                                let _ = app.emit("companion-add-item", serde_json::json!({ "text": text }));
                            }
                        }
                    } else if v["type"] == "saveTemplate" {
                        // 手机编辑模板：保存为用户模板并自动启用
                        if let (Some(name), Some(slots)) = (v["name"].as_str(), v["slots"].as_array()) {
                            let name = name.trim();
                            if !name.is_empty() && name.len() <= 60 && slots.len() <= 60 {
                                let _ = app.emit(
                                    "companion-save-template",
                                    serde_json::json!({ "name": name, "slots": slots }),
                                );
                            }
                        }
                    } else if v["type"] == "saveCurrentTemplate" {
                        // 手机：把桌面当前面板存成模板
                        if let Some(name) = v["name"].as_str() {
                            let name = name.trim();
                            if !name.is_empty() && name.len() <= 60 {
                                let _ = app.emit(
                                    "companion-save-current-template",
                                    serde_json::json!({ "name": name }),
                                );
                            }
                        }
                    } else if v["type"] == "deleteTemplate" {
                        // 手机：删除用户模板（内置模板不会被删）
                        if let Some(name) = v["name"].as_str() {
                            let name = name.trim();
                            if !name.is_empty() && name.len() <= 60 {
                                let _ = app.emit(
                                    "companion-delete-template",
                                    serde_json::json!({ "name": name }),
                                );
                            }
                        }
                    } else if v["type"] == "addSlot" {
                        // 手机长按空白处新增方块
                        if let Some(name) = v["name"].as_str() {
                            let name = name.trim();
                            if !name.is_empty() && name.len() <= 40 {
                                let _ = app.emit("companion-add-slot", v.clone());
                            }
                        }
                    } else if v["type"] == "template" {
                        // 手机设置页：模板切换（App 层校验名字在启用列表内）
                        if let Some(name) = v["name"].as_str() {
                            let _ = app.emit("companion-template", name.to_string());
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
    clients.lock().unwrap().remove(&id);
    notify_clients_changed(app, &clients);
    let _ = ws.close(None);
}

/// 启动 HTTP+WS 监听（端口被占时从 port 起顺延尝试 10 个），返回外屏地址
pub fn start(app: tauri::AppHandle, shared: &Companion, port: u16) -> Result<String, String> {
    let p = shared.port.load(Ordering::Relaxed);
    if p != 0 && !shared.shutdown.load(Ordering::Relaxed) {
        return Ok(url_for(p)); // 已在运行
    }
    shared.shutdown.store(false, Ordering::Relaxed);

    let shutdown = shared.shutdown.clone();
    let clients = shared.clients.clone();
    let latest = shared.latest.clone();
    let latest_aux = shared.latest_aux.clone();
    let app2 = app.clone();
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
        let next_id = Arc::new(AtomicU64::new(1));
        loop {
            if shutdown.load(Ordering::Relaxed) {
                break;
            }
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    // 小帧立即发：WS 广播/指令都是小包，Nagle 攒包会多出几百毫秒延迟
                    let _ = stream.set_nodelay(true);
                    let (shutdown, clients, latest, latest_aux) = (
                        shutdown.clone(),
                        clients.clone(),
                        latest.clone(),
                        latest_aux.clone(),
                    );
                    let app = app2.clone();
                    let next_id = next_id.clone();
                    std::thread::spawn(move || {
                        handle_stream(stream, shutdown, clients, latest, latest_aux, &next_id, &app);
                    });
                }
                Err(_) => std::thread::sleep(Duration::from_millis(200)),
            }
        }
        running_in_thread.store(false, Ordering::Relaxed);
        clients.lock().unwrap().clear();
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
    shared.port.store(p, Ordering::Relaxed);
    Ok(url_for(p))
}

pub fn stop(shared: &Companion) {
    shared.shutdown.store(true, Ordering::Relaxed);
    shared.port.store(0, Ordering::Relaxed);
    shared.clients.lock().unwrap().clear();
    shared.latest.lock().unwrap().clear();
    shared.latest_aux.lock().unwrap().clear();
}

/// 保存最新状态并推给所有已连接的手机
pub fn broadcast(shared: &Companion, payload: String) -> Result<(), String> {
    *shared.latest.lock().map_err(|e| e.to_string())? = payload.clone();
    fanout(shared, payload);
    Ok(())
}

/// 辅助快照（程序使用等低频数据）：只进 aux 槽，绝不覆盖主状态
pub fn broadcast_aux(shared: &Companion, payload: String) -> Result<(), String> {
    *shared.latest_aux.lock().map_err(|e| e.to_string())? = payload.clone();
    fanout(shared, payload);
    Ok(())
}

fn fanout(shared: &Companion, payload: String) {
    let clients = match shared.clients.lock() {
        Ok(c) => c,
        Err(_) => return,
    };
    for tx in clients.values() {
        let _ = tx.send(payload.clone()); // 没人收就丢，不阻塞命令
    }
}
