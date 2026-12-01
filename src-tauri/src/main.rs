// Windows 下隐藏_release_构建的控制台窗口；调试构建保留控制台方便看日志
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    time_stack_lib::run()
}
