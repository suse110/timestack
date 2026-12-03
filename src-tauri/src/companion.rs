//! 手机外屏服务：局域网内的 HTTP（供手机浏览器打开页面）+ WebSocket（实时状态推送与轻量指令）。
//! 桌面是唯一数据源：手机页面的所有变更（停止/恢复）都只发指令，由桌面状态机执行。
//! Tauri 命令壳在 lib.rs（宏作用域限制），本模块只提供普通函数。

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::Emitter;
use tungstenite::{Message, WebSocket};

type ClientMap = Arc<Mutex<HashMap<u64, mpsc::Sender<String>>>>;

/// 全局共享：已连接的手机客户端与最新状态
pub struct Companion {
    pub shutdown: Arc<AtomicBool>,
    pub port: AtomicU16,
    pub clients: ClientMap,
    pub latest: Arc<Mutex<String>>,
}

impl Companion {
    pub fn new() -> Self {
        Self {
            shutdown: Arc::new(AtomicBool::new(false)),
            port: AtomicU16::new(0),
            clients: Arc::new(Mutex::new(HashMap::new())),
            latest: Arc::new(Mutex::new(String::new())),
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

fn serve_html(mut stream: TcpStream) {
    let html = include_str!("../companion.html");
    let body = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        html.len(),
        html
    );
    let _ = stream.write_all(body.as_bytes());
    let _ = stream.flush();
}

/// 单个手机连接：先按 HTTP 解析请求行，/ws 升级为 WebSocket，其余回外屏页面
fn handle_stream(
    stream: TcpStream,
    shutdown: Arc<AtomicBool>,
    clients: ClientMap,
    latest: Arc<Mutex<String>>,
    next_id: &AtomicU64,
    app: &tauri::AppHandle,
) {
    let stream = stream;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut reader = match stream.try_clone() {
        Ok(s) => BufReader::new(s),
        Err(_) => return,
    };
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return;
    }
    let path = request_line.split_whitespace().nth(1).unwrap_or("/").to_string();
    // 读掉剩余请求头
    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) if line.trim().is_empty() => break,
            Ok(_) => continue,
            Err(_) => return,
        }
    }

    if path.starts_with("/ws") {
        let ws = match tungstenite::accept(stream) {
            Ok(w) => w,
            Err(_) => return,
        };
        ws_session(ws, shutdown, clients, latest, next_id, app);
    } else {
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
    next_id: &AtomicU64,
    app: &tauri::AppHandle,
) {
    let _ = ws.get_ref().set_read_timeout(Some(Duration::from_secs(1)));
    let id = next_id.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel::<String>();
    clients.lock().unwrap().insert(id, tx);

    // 连接建立即推最新状态
    if let Ok(latest) = latest.lock() {
        if !latest.is_empty() {
            let _ = ws.send(Message::text(latest.clone()));
        }
    }

    loop {
        if shutdown.load(Ordering::Relaxed) {
            break;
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
                            let _ = app.emit("companion-resume", slot.to_string());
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
                    let (shutdown, clients, latest) =
                        (shutdown.clone(), clients.clone(), latest.clone());
                    let app = app2.clone();
                    let next_id = next_id.clone();
                    std::thread::spawn(move || {
                        handle_stream(stream, shutdown, clients, latest, &next_id, &app);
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
}

/// 保存最新状态并推给所有已连接的手机
pub fn broadcast(shared: &Companion, payload: String) -> Result<(), String> {
    *shared.latest.lock().map_err(|e| e.to_string())? = payload.clone();
    let clients = shared.clients.lock().map_err(|e| e.to_string())?;
    for tx in clients.values() {
        let _ = tx.send(payload.clone()); // 没人收就丢，不阻塞命令
    }
    Ok(())
}
