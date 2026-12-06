# TimeStack 8 项易用性修复设计

日期：2026-12-06
状态：待复核
范围：桌面端 + 手机外屏

## 1. 目标

修复用户列出的 8 个易用性问题，不改变计时状态机、数据模型和账号隔离边界：

1. 手机设置页最底部文字被底部页签遮挡。
2. 模板编辑框显示在设置弹窗背后。
3. 模板列表出现同名模板（当前有两个「休息日」）。
4. 已连接手机不显示手机 IP。
5. 计划入口只在「今天」页，且计划行操作过重。
6. 顶栏「＋ 方块」按钮多余。
7. 导入任务、模板选择、迷你条移到第一行右侧。
8. 手机挂起任务没有直接结束入口，且桌面/手机对「结束」的语义要一致。

## 2. 非目标

- 不改变计划的数据字段（`plannedDate` / `plannedMin`）。
- 不改变挂起栈的持久化格式。
- 不新增云端、账号或配对协议。
- 不重做手机外屏整体布局。
- 不引入新的 UI 框架或图标库。

## 3. 已确认的决策

| 决策点 | 选择 |
|---|---|
| 计划入口形态 | 方块面板内联计划卡，和「今天」页共用组件 |
| 第一行按钮顺序 | 设置保持最右 |
| 手机挂起 × 语义 | 点 × = 结束该挂起任务；不能丢失已累计时长；桌面与手机一致 |

## 4. 逐项设计

### 4.1 手机设置页底部被页签遮挡

**根因**

`src-tauri/companion.html` 中：

- `body` 使用 `height: 100%` + `overflow-y: auto` + `padding-bottom: 58px`。
- 内容变长后，`padding-bottom` 留在 100% 高度的 body 盒子里，没有跟在滚动内容末尾。
- 实测 390×844、长设置页：最后一行 `bottom = 820`，底部页签 `top = 807`，重叠约 13px。

**改法**

- 去掉 `body` 的 `padding-bottom: 58px`。
- 把安全间距放到页签页面内容末尾：
  ```css
  section.tab-page {
    padding: 16px 24px calc(72px + env(safe-area-inset-bottom));
  }
  ```
- 保留 `#tabs` 的 `padding-bottom: env(safe-area-inset-bottom)`。
- 桌面设置弹窗顺手把 `.modal-body` 底部内边距从 16px 提到 24px，作为防御性留白，不改布局。

**验收**

- 手机设置页滚到最底部，最后一行完整可见，不被页签遮挡。
- iPhone 安全区机型上仍有足够间距。
- 面板/今天/统计页底部也不被页签压住。

### 4.2 模板编辑框显示在设置背后

**根因**

`src/ui/App.tsx` 渲染顺序：

```tsx
{modal && <Modals state={modal} />}
{settingsOpen && <SettingsDialog ... />}
```

两者都使用 `.backdrop`，z-index 都是 60；`SettingsDialog` 后渲染，所以盖住模板编辑框。

**改法**

- 把 `{modal && <Modals state={modal} />}` 移到 `SettingsDialog` 和 `HelpPanel` 之后渲染，让模板编辑框位于最上层。
- 设置弹窗保持打开；关闭模板编辑后回到设置，不丢上下文。
- 不改变 `.backdrop` 的 z-index，避免影响 toast/撤销条/右键菜单的层级。

**验收**

- 设置 → 模板「编辑」→ 编辑框显示在设置前面。
- 保存/取消模板后，设置弹窗仍在。
- 其他弹窗（备注、方块、导入）层级不受影响。

### 4.3 同名模板

**根因**

`src/ui/App.tsx`：

```ts
const allTemplates = useMemo(
  () => [...settings.userTemplates, ...BUILTIN_TEMPLATES],
  [settings.userTemplates],
);
```

没有按名字去重。编辑内置模板会保存一个同名用户模板（这是设计意图），于是列表里同时出现内置版和用户版。

**改法**

- `allTemplates` 按名字去重，用户模板优先：
  ```ts
  const allTemplates = useMemo(() => {
    const seen = new Set<string>();
    const out: Template[] = [];
    for (const t of [...settings.userTemplates, ...BUILTIN_TEMPLATES]) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      out.push(t);
    }
    return out;
  }, [settings.userTemplates]);
  ```
- `enabledTemplates` 继续从去重后的 `allTemplates` 派生，自然去重。
- 模板编辑器说明改为「同名会覆盖，不会出现两个同名模板」。
- 新建模板时，如果名字已存在，先 `window.confirm`：「已有同名模板「X」，保存会覆盖它，继续？」。编辑现有模板时保存同名不弹确认。
- 不改持久化数据；旧的同名用户模板由去重逻辑直接隐藏，删除用户模板后会露出内置版本。

**验收**

- 设置页模板列表不再出现两个「休息日」。
- 编辑内置模板后仍只有一条，且用户版本生效。
- 新建同名模板会提示覆盖，不会产生第二条。
- 顶栏「模板…」下拉和自动切换选项都不重复。

### 4.4 已连接手机显示 IP

**根因**

`src-tauri/src/companion.rs` 的 `ClientMap` 只存 `mpsc::Sender<String>`，没有记录 WebSocket 的 peer 地址。

**改法**

- 客户端集合改为保存发送通道 + IP：
  ```rust
  struct ClientHandle {
      tx: mpsc::Sender<String>,
      ip: String,
  }
  type ClientMap = Arc<Mutex<HashMap<u64, ClientHandle>>>;
  ```
- `ws_session` 建立时读取 `ws.get_ref().peer_addr()`，保存 IP；IPv4-mapped IPv6（`::ffff:192.168.1.5`）显示时去掉前缀。
- `notify_clients_changed` 广播：
  ```json
  { "count": 1, "peers": ["192.168.5.23"] }
  ```
- `clients_count` 保留；新增 `clients_peers(registry, account_id) -> Vec<String>`，去重、排序。
- Tauri 命令：
  - `companion_clients(account_id)` 返回 `{ count, peers }`，仍只允许主人窗口调用，供「家庭账号」列表使用。
  - 新增 `companion_peers()`，按窗口所属账号返回 `{ count, peers }`，供任意账号的设置页首次打开时拉取。
- 前端：
  - `App.tsx` 的 `companion-clients` 监听改为 `{ count, peers }`，状态从数字改为对象。
  - 设置弹窗打开时调用 `companion_peers()` 拉一次当前账号的连接快照，避免「手机先连上、设置后打开」时显示为空。
  - 设置 → 手机外屏：「已连接 1 台手机 · 192.168.5.23」；多台用「、」分隔；无连接显示「暂无手机连接」。
  - `FamilyAccounts.tsx` 每行显示「N 台手机在线（IP、IP）」。
- 注意：IP 是 TCP peer 地址，NAT/代理下可能显示出口地址；同一手机多个标签页按 IP 去重。

**验收**

- 手机连上后，设置页显示手机 IP。
- 断开后 IP 消失。
- 家庭账号列表能看到各账号手机的 IP。
- 无手机连接时不显示空括号。

### 4.5 计划交互重做

**根因**

- 添加入口只在「今天」页的计划区。
- 添加需要：切页签 → 输入 → 选方块 → 点「加入计划」。
- 每行常驻时间输入、方块名、完成、开始、移除五个控件，视觉和操作都重。

**改法**

新增 `src/ui/PlanPanel.tsx`，把计划 UI 从 `TodayView.tsx` 抽出来，两处复用：

- `variant="grid"`：方块面板顶部，可折叠。
- `variant="today"`：今天页顶部，保持现有上下文。

方块面板用一个纵向容器承载计划卡和方块网格，避免计划卡被 `flex-wrap` 当成方块排列：

```tsx
{view === "grid" && (
  <div className="grid-view">
    <PlanPanel date={todayKey} variant="grid" focusToken={planFocus} />
    <TileGrid asym={settings.layout === "asym"} />
  </div>
)}
```

```css
.grid-view {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.grid-view > .tile-grid {
  flex: 1;
  min-height: 0;
}
```

计划卡固定在方块网格上方，不随方块滚动；列表过长时在卡片内部滚动。

**添加计划**

- 一行输入，支持在末尾写时间：
  - `写报告 14:00`
  - `写报告 @14:00`
  - 不写时间 = 今天做、不排具体时间。
- 解析规则：去掉末尾 `@?H:MM` / `@?HH:MM`，剩余文本作为计划名；时间非法则按普通文本处理。
- 方块默认顺序：正在计时 → 上次选择 → `chore` → 第一个方块；旁边保留一个紧凑方块选择器，不强制每次选。
- 回车添加；同方块下同名未完成子项复用，不新建重复子项。
- 添加后清空输入并保持焦点，方便连续录入。

**计划行**

- 左侧 ✓：标记完成。
- 时间做成 chip：默认显示 `14:00` 或 `—`，点击才展开 `<input type="time">`，失焦/回车保存。
- 任务名：点击直接开始计时；行尾保留一个小的 ▶ 按钮，保证可发现性。
- 方块名：小色点 + 名称，作为归属提示。
- 移除：桌面悬停显示 ×，触屏用长按/右键菜单；不常驻占五分之一宽度。
- 已完成项默认收起，点「已完成 N」展开。
- 保留现有右键菜单：清除计划时间、标记完成、开始计时、从今日计划移除。

**入口**

- 第一行右侧加「＋ 计划」按钮：点击切到方块面板并聚焦计划输入框。
- 方块面板的计划卡默认展开；可折叠成一行摘要，但添加输入始终可见。
- 今天页继续显示同一份计划列表，不再作为唯一添加入口。

**可选（本次不做，除非复核时要求）**

- 给非今天日期排计划。当前仍只允许今天添加，避免扩大范围。

**验收**

- 在方块面板直接输入 `写报告 14:00` 回车，计划出现在 14:00。
- 点击计划行能开始计时。
- 点时间 chip 能改时间；点 ✓ 能完成；右键能移除。
- 今天页和方块面板看到同一份计划。
- 第一行「＋ 计划」能切到方块面板并聚焦输入框。
- 计划行在窄窗口不横向溢出。

### 4.6 删除「＋ 方块」按钮

**根因**

`App.tsx` 命令区保留了「＋ 方块」按钮；空白处右键菜单已有「＋ 新增一个方块」（`Tile.tsx:1205`）。

**改法**

- 删除命令区的「＋ 方块」`ghost-btn`。
- 保留空白处右键菜单和手机长按新增。
- 检查帮助/README 中是否提到该按钮，如有则同步措辞。

**验收**

- 第一行/第二行不再有「＋ 方块」。
- 方块面板空白处右键仍能新增方块。
- 手机长按空白处仍能新增方块。

### 4.7 导入/模板/迷你条移到第一行

**根因**

这三个操作在第二行 `.command-actions`，和快速输入挤在一起。

**改法**

- 移到第一行 `.app-bar-actions`，顺序：
  ```
  今日 · 时钟 · ＋计划 · 导入任务 · 模板… · 迷你条 · ? · ⚙
  ```
- 设置按钮保持最右。
- 第二行只保留快速加任务输入和今日时间带，`command-actions` 移除。
- 窄窗口沿用现有规则：`<1100px` 隐藏 `.btn-label` 只留图标；模板下拉限制最大宽度。
- 「迷你条」仍只在 Tauri 环境渲染。

**验收**

- 第一行能看到导入、模板、迷你条、计划按钮。
- 第二行只剩快速输入和时间带，视觉更轻。
- 820px 宽窗口不出现横向滚动。
- 模板下拉仍能快速应用模板。

### 4.8 手机挂起任务直接结束

**根因**

- 手机挂起 chip 只有一个按钮，点击是恢复；没有结束入口。
- 桌面挂起 chip 有 ×，但文案是「移出挂起栈」，容易被理解为会丢时长。

**关键事实**

`TimeStackCore.pushCurrent()` 在挂起时会先调用 `commitActive(now, false)`，把当前这段写入 `segments`，然后把累计时长放进 `StackEntry.accumulatedMs`。因此：

- 挂起任务已产生的时长**已经落盘**。
- 从挂起栈移除只删除「可恢复的会话入口」，不会删除历史片段。
- 桌面和手机都应按「结束任务（保留已记录时长）」来理解 ×。

**改法**

- 手机挂起 chip 改成两段：
  ```html
  <div class="chip stack-chip">
    <button class="stack-main">任务名 ⏸12′</button>
    <button class="stack-x" aria-label="结束挂起任务">×</button>
  </div>
  ```
  - 点主体 = 恢复。
  - 点 × = 结束该挂起任务；× 的触控宽度至少 32px，避免误点主体。
- × 发送：
  ```json
  { "type": "removeStack", "slotId": "...", "sessionId": "..." }
  ```
- Rust `companion.rs` 把 `sessionId` 一并转发到 `companion-remove-stack`。
- `App.tsx` 处理：
  - 有 `sessionId` 时按 session 精确找 `core.stack` 下标，调用 `core.removeStackAt(idx)`。
  - 没有 `sessionId` 时退回现有 `core.longPress(slotId)`。
- 桌面挂起 chip 的 ×：
  - 文案改为「结束这个挂起任务（已记录时长会保留）」。
  - 点击后 toast：「已结束挂起任务「X」，已记录时长保留」。
- 手机长按菜单里的「× 从挂起栈移出」改为「⏹ 结束挂起任务（保留已记录时长）」。
- 手机点 × 后 `phint("已结束挂起任务，已记录时长保留")`，chip 随下一次广播消失。
- 不新增二次确认：用户明确要「直接结束」；时长本来就在历史里。

**验收**

- 手机挂起 chip 有可见的 ×。
- 点 × 后 chip 消失，桌面挂起栈同步减少。
- 历史/今天页仍能看到该任务已记录的片段。
- 桌面 × 与手机 × 行为一致。
- 点 chip 主体仍是恢复，不会误触发结束。

## 5. 实现影响

预计修改：

- `src/ui/App.tsx`
  - 调整 `Modals` 渲染顺序。
  - `allTemplates` 去重；`enabledTemplates` 派生。
  - 第一行按钮重排，删除「＋ 方块」，新增「＋ 计划」。
  - `companion-clients` 状态改为 `{ count, peers }`；设置页显示 IP。
  - 挂起 chip × 文案/toast；`companion-remove-stack` 支持 `sessionId`。
  - 用 `.grid-view` 容器把 `PlanPanel` 和 `TileGrid` 纵向组合，并把计划聚焦 token 传给 `PlanPanel`。
- `src/ui/PlanPanel.tsx`（新增）
  - 计划添加、解析时间、列表、行操作、折叠。
- `src/ui/TodayView.tsx`
  - 移除内联计划实现，改用 `PlanPanel`。
- `src/ui/Modals.tsx`
  - 模板编辑器说明与同名覆盖确认；可能接收 `existingTemplateNames`。
- `src/ui/styles.css`
  - 计划卡/计划行新样式；`.grid-view` 布局；第一行按钮布局；设置弹窗底部留白。
- `src/ui/FamilyAccounts.tsx`
  - `companion_clients` 返回 `{ count, peers }`，显示 IP。
- `src-tauri/companion.html`
  - 挂起 chip 的 ×；页签安全间距；长按菜单文案。
- `src-tauri/src/companion.rs`
  - `ClientMap` 记录 IP；`clients_peers`；广播 `{count, peers}`；转发 `removeStack.sessionId`。
- `src-tauri/src/lib.rs`
  - `companion_clients` 返回 `{count, peers}`；新增 `companion_peers`。
- `README.md`
  - 如果提到「＋ 方块」或计划入口，同步更新。

不修改：

- `src/core/*` 的计时、挂起、计划数据字段。
- 账号隔离、配对、settings 持久化。
- 手机 token/配对协议。

## 6. 验证

实现后运行：

```powershell
.\node_modules\.bin\tsc.cmd --noEmit
node scripts/core-smoke.mjs
node scripts/ui-smoke.mjs
.\node_modules\.bin\vite.cmd build
cargo test --manifest-path src-tauri/Cargo.toml
```

手动/CDP 验证：

1. 手机长设置页滚到底，最后一行不被页签遮挡。
2. 设置 → 模板编辑，编辑框在设置前面。
3. 模板列表无同名；新建同名有覆盖确认。
4. 手机连接后设置页显示 IP；断开后消失。
5. 方块面板添加 `写报告 14:00`、点击开始、改时间、完成、右键移除。
6. 第一行无「＋ 方块」，有导入/模板/迷你条/计划。
7. 手机挂起 chip 点 × 后消失，桌面挂起栈同步，历史片段保留。
8. 820×560 桌面窗口和 390×844 手机视口无横向溢出。

## 7. 验收标准

- 8 个问题全部有可见修复，没有遗漏。
- 不破坏现有计时、挂起、补时、撤销、导入、模板、账号隔离逻辑。
- 桌面和手机对「结束挂起任务」的语义一致：结束会话，保留已记录时长。
- 类型检查、构建、core smoke、ui smoke、cargo test 全部通过。
