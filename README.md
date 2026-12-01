# TimeStack

桌面中断式时间记录。点方块开始计时，点另一个方块即打断并挂起当前任务，打断结束后自动恢复。

## 目录

```
src/core/        状态机与规则（不依赖 React / Tauri，可单独测试）
  TimeStackCore.ts  计时、打断压栈、子项与方块管理、补时
  report.ts         任意时间段的统计、Markdown / CSV 导出
  import.ts         表格粘贴解析
  ai/config.ts      AI 接口配置（第二、三期功能）
src/store/       存储适配：浏览器用 localStorage，桌面端走 Rust 的 SQLite
src/ui/          界面
src-tauri/       Tauri 2 + SQLite 后端
scripts/         核心状态机冒烟测试
```

## 开发

本机 Node v25 自带的 npm 已损坏，用 corepack 拉的 pnpm：

```
corepack pnpm install
corepack pnpm dev            # 浏览器里跑界面（数据存 localStorage）
corepack pnpm test:core      # 状态机冒烟测试
corepack pnpm tauri dev      # 桌面版（数据存 SQLite）
corepack pnpm tauri build
```

Rust 工具链在 `C:\Users\zem\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin`，不在 PATH 里，
运行 tauri 命令前需要先加进去。

## 交互

| 操作 | 效果 |
|---|---|
| 点空闲方块 | 开始计时；若已有任务在跑，旧任务挂起 |
| 点运行中的方块 | 停止；有挂起项则自动恢复 |
| 点挂起中的方块 | 恢复它，当前任务挂起 |
| 运行中上下滑 / 滚轮 | 只预览其他子项，不切走；超 1 分钟后底栏出现「打断」/「切走」两个按钮 |
| 左滑 | 标记当前子项完成并归档 |
| 右滑 | 补备注 / 调开始时间 |
| 长按 | 运行中：收工并清空挂起栈；空闲：编辑方块 |
| 右键 | 完整菜单 |
| 顶栏输入框 / F2 | 快速加任务，「核心研发 补单测」直接归到该方块 |
| Ctrl+V | 粘贴表格批量导入 |

## 时间校准

- 开始计时后：把开始时间往前补。与上一条紧邻时从上一条尾段划过来；中间有空档时只填空档，
  要动上一条必须勾选确认。
- 结束计时后：把结束时间往早扣。
- 「今天做了什么」里的斜纹空白可点击补录。

## 计划

- [x] 核心计时、打断压栈、同方块打断、补时
- [x] 历史记录、日 / 周 / 月 / 年 / 自定义报告、Markdown / CSV / JSON 导出
- [x] 表格导入、快速加任务、每周目标
- [ ] 系统托盘、置顶迷你条、全局快捷键
- [ ] 键鼠空闲检测（离座归来一键归档）
- [ ] 常用方块自动置顶、工作日 / 周末两套布局、长时提醒
- [ ] Android 旧手机作外置屏（局域网 WebSocket，桌面为唯一数据源）
- [ ] AI：问时间、周报成稿、备注扩写、模式发现；窗口标题识别、空闲归档、智能分桶、一句话建方块
- [ ] 自动备份到 NAS
