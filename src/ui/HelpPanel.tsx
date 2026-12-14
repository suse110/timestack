import { useEffect, useState } from "react";
import pkg from "../../package.json";

const GROUPS: { title: string; rows: [string, string][] }[] = [
  {
    title: "计时",
    rows: [
      ["点击方块", "开始 / 停止当前子项"],
      ["上下滑 / 滚轮", "浏览子项；运行中只预览，点一下才确认"],
      ["长按", "运行格收工清栈 · 空闲格编辑"],
      ["双击方块 / 组头", "编辑方块（含子项拆分方向）"],
    ],
  },
  {
    title: "手势",
    rows: [
      ["右滑", "备注当前进行中的一段（可在设置改）"],
      ["左滑", "完成当前子项（可在设置改）"],
      ["右键", "完整快捷菜单"],
    ],
  },
  {
    title: "数据",
    rows: [
      ["F2", "聚焦快速加任务"],
      ["1 写作", "快速加到 1 号方块；#备注 可写多条"],
      ["Ctrl+V", "直接粘贴表格导入任务"],
    ],
  },
  {
    title: "窗口",
    rows: [
      ["Ctrl+Alt+T", "显示 / 隐藏主窗口"],
      ["Ctrl+Alt+M", "显示 / 隐藏迷你条"],
      ["Ctrl+Alt+S", "停止当前计时（有挂起则恢复上一项）"],
      ["Ctrl+Alt+K", "快速切换面板：输入名字过滤，回车开始；选中「运行中」= 挂起它并自动继续最近挂起的一项。默认执行后面板不关，Ctrl+Enter 执行并关闭"],
      ["改快捷键", "设置 → 通用 → 全局快捷键；冲突会当场提示，改完立即生效"],
      ["迷你条双击", "打开主窗口"],
      ["迷你条右键", "按方块选择子项 / 恢复挂起 / 完成当前"],
    ],
  },
];

const GUIDE: { title: string; rows: [string, string][] }[] = [
  {
    title: "开始使用",
    rows: [
      ["F2", "聚焦顶部加任务框；写完回车就进收件箱 / 方块 / 今日计划"],
      ["点方块", "开始 / 停止当前子项；长按可以收工清栈或编辑方块"],
      ["任务行", "可估时、排期、截止、完成；右键「任务设置」一个入口改名称/分类/标签/清单/依赖/备注，完成后还能恢复为待办"],
      ["计划", "按天排期：日 / 周 / 月切换，开始时间与截止日期独立；固定时间只给会议和约好的事"],
      ["改记录", "逐段明细点「改」可改日期与起止时间，正在计时那段也能改开始时间；日期/时间框支持滚轮（日期 ±1 天 · Shift ±7；时间 ±1 分 · Shift ±5 · Ctrl ±15）、左右拖动与直接输入（10:59 / +5）；重叠按本次改动优先，8 秒内可撤销"],
    ],
  },
  {
    title: "备注与洞察",
    rows: [
      ["右滑方块", "给当前正在计时的这一段写工作备注；没在计时就补最近一段"],
      ["右键任务", "补充任务备注；任务备注跟任务走，不写进时间流水"],
      ["备注时间", "新增备注时记录写入时间，之后每次修改都会更新时间；弹窗和洞察列表都能看到"],
      ["洞察 → 备注", "按日期 / 按事项查看工作日志，支持搜索、就地编辑和复制"],
    ],
  },
  {
    title: "任务写法",
    rows: [
      ["写周报", "进收件箱"],
      ["1 写周报", "按编号归到方块"],
      ["核心研发 写周报", "按名称归到方块"],
      ["写周报 明天 14:00", "指定日期与固定时间"],
      ["写周报 !周五", "设截止日期（只到天），与开始时间独立；只设截止也会在截止当天进今日计划"],
      ["写周报 ~1h30 #等评审", "估时 + 备注，也可写 #备注一条 #备注两条"],
      ["健身 每周五", "每周重复；写 每周五 19:00 可带时间"],
      ["*14:30 起来走走", "提醒：到点弹常驻醒目卡 + 系统通知 + 窗口置顶，只响不记时；也支持 *每天 09:00 / *每3天 08:00 / *工作日 18:30 / *每周一三五 / *明天 21:00"],
    ],
  },
  {
    title: "数据与安全",
    rows: [
      ["桌面 SQLite", "数据只存本机，按账号隔离；手机只是显示器和遥控器"],
      ["设置 → 数据", "备份 JSON；洞察页可导出 Markdown / CSV；程序分类可按 exe 加覆盖规则"],
      ["演示模式", "从登录页、帮助或设置进入；只读示例数据，不影响真实账号"],
    ],
  },
  {
    title: "其他",
    rows: [
      ["手机外屏", "设置里开启，同一 Wi‑Fi 下用手机浏览器打开外屏地址"],
      ["休息统计", "只统计当天第一段工作到最后一段工作之间的休息"],
      ["窗口", "Ctrl+Alt+T 显隐主窗 · Ctrl+Alt+M 迷你条 · Ctrl+Alt+S 停止计时 · Ctrl+Alt+K 快速切换"],
    ],
  },
];

type HelpTab = "shortcuts" | "guide" | "about";

/** 顶部 `?` 打开的帮助与关于面板：快捷键、使用说明、版本信息。 */
export function HelpPanel({ onClose, onStartDemo }: { onClose: () => void; onStartDemo?: () => void }) {
  const [tab, setTab] = useState<HelpTab>("shortcuts");
  const [appVersion, setAppVersion] = useState(pkg.version);
  const [tauriVersion, setTauriVersion] = useState<string | null>(null);
  const desktop = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (!desktop) return;
    let dead = false;
    void import("@tauri-apps/api/app")
      .then(({ getVersion, getTauriVersion }) =>
        Promise.all([getVersion().catch(() => pkg.version), getTauriVersion().catch(() => null)]),
      )
      .then(([v, t]) => {
        if (dead) return;
        if (v) setAppVersion(v);
        if (t) setTauriVersion(t);
      })
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [desktop]);

  const rows = (groups: typeof GROUPS) =>
    groups.map((group) => (
      <section key={group.title} className="help-group">
        <h3>{group.title}</h3>
        {group.rows.map(([key, desc]) => (
          <div key={key} className="help-row">
            <span className="kbd">{key}</span>
            <span>{desc}</span>
          </div>
        ))}
      </section>
    ));

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal help-modal">
        <div className="modal-head">
          <span>帮助与关于</span>
          <button className="mini" onClick={onClose} aria-label="关闭帮助">
            ×
          </button>
        </div>
        <div className="seg help-tabs">
          <button className={tab === "shortcuts" ? "on" : ""} onClick={() => setTab("shortcuts")}>
            快捷键
          </button>
          <button className={tab === "guide" ? "on" : ""} onClick={() => setTab("guide")}>
            使用说明
          </button>
          <button className={tab === "about" ? "on" : ""} onClick={() => setTab("about")}>
            关于
          </button>
        </div>
        <div className="modal-body help-body">
          {tab === "shortcuts" && rows(GROUPS)}
          {tab === "guide" && rows(GUIDE)}
          {tab === "about" && (
            <div className="help-about">
              <div className="help-about-brand">TimeStack</div>
              <div className="help-about-version">版本 {appVersion}</div>
              <div className="help-about-grid">
                <span>运行环境</span>
                <b>{desktop ? "桌面版" : "浏览器预览"}</b>
                {desktop && (
                  <>
                    <span>Tauri</span>
                    <b>{tauriVersion ?? "读取中…"}</b>
                  </>
                )}
                <span>数据</span>
                <b>{desktop ? "本机 SQLite · 按账号隔离" : "浏览器本地存储"}</b>
              </div>
              <p className="help-about-note">
                桌面是唯一数据源；手机外屏只负责显示和发送指令。换账号不会混数据，演示模式也不会写进真实账号。
              </p>
            </div>
          )}
        </div>
        <div className="modal-foot">
          <div className="row">
            {onStartDemo && (
              <button className="mini" onClick={onStartDemo}>
                先看看演示
              </button>
            )}
            <span className="muted">TimeStack v{appVersion} · 按 Esc 或点击背景关闭</span>
          </div>
          <button className="primary" onClick={onClose}>
            知道了
          </button>
        </div>
      </div>
    </div>
  );
}
