import { memo, useDeferredValue, useEffect, useRef, useState } from "react";
import { alarmOccursOn, describeAlarmRepeat, minutesToAlarmTime } from "../core/alarms";
import type { Alarm, Task } from "../core/types";
import { fmtActualMs, fmtEstimate, fmtPlanMin, remainingWakingMin } from "../core/plan";
import { dateKey } from "../core/format";
import { useCoreData, useNow } from "./hooks";
import { DoneTaskRow, TaskRow } from "./TaskRow";
import { PlanView } from "./PlanView";
import { AlarmEditor } from "./AlarmCard";
import { getOnboarded, setOnboarded } from "../account";

type Tab = "inbox" | "today" | "plan" | "reminders" | "all";

/** 「全部」tab 每次最多挂载多少行：未完成任务上千时，一次性造出上千行 + 分类下拉会直接卡住 */
const ALL_CHUNK = 150;

/** 任务卡：工作台三筛选；今天页只显示今日计划。 */
export const TaskPanel = memo(function TaskPanel({
  date,
  variant,
  initialTab = "today",
  capacityMin = 480,
}: {
  date: string;
  variant: "grid" | "today";
  initialTab?: Tab;
  capacityMin?: number;
}) {
  // 只订阅数据变化：滚轮 / 切方块这类纯展示操作不该让整个面板重算
  const c = useCoreData();
  const nowMs = useNow(30000);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [query, setQuery] = useState("");
  // 搜索用延迟值：输入框保持跟手，过滤/渲染让出一帧再做
  const deferredQuery = useDeferredValue(query);
  const [sort, setSort] = useState<"smart" | "estimate" | "created">("smart");
  const [showDone, setShowDone] = useState(false);
  const [showDoneAll, setShowDoneAll] = useState(false);
  const [doneLimit, setDoneLimit] = useState(50);
  const [allLimit, setAllLimit] = useState(ALL_CHUNK);
  const [editingAlarmId, setEditingAlarmId] = useState<string | null>(null);
  const [onboarding, setOnboarding] = useState(false);
  useEffect(() => {
    let dead = false;
    void getOnboarded()
      .then((done) => {
        if (!dead) setOnboarding(!done);
      })
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, []);
  // 网格上方的任务卡默认收成单行摘要条，把空间还给方块；今天页常开
  const [open, setOpen] = useState(variant === "today" || initialTab !== "today");
  // 工作台里的任务列表是浮层：展开只盖住方块，不参与布局，任务再多也不会把方块挤下去
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open || variant !== "grid") return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      // 从面板打开的安排弹窗 / 右键菜单不算「点外面」：排完一期不该把面板一起收掉
      if (target?.closest?.(".modal, .backdrop, .ctx")) return;
      if (!panelRef.current?.contains(target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, variant]);

  const todayKey = dateKey(nowMs);
  const alarms = c.alarms.slice().sort((a, b) => a.minute - b.minute);
  const todayReminders = alarms.filter((a) => alarmOccursOn(a, date));
  const activeReminderCount = alarms.filter((a) => a.enabled).length;
  const inbox = c.inboxTasks();
  const planned = c.todayTasks(date);
  const carried = c.carriedTasks();
  const all = c.openTasks();
  const todayCount = planned.length + carried.length;
  const doneToday = c.tasks.filter((t) => t.done && (t.plannedDate === date || t.dueDate === date));
  const doneAll = c.doneTasks();
  const estimateMin = c.plannedEstimateMin(date);
  const actualMs = c.plannedActualMs(date);
  const isToday = date === todayKey;
  const remainingMin = remainingWakingMin(nowMs);
  const overbooked = isToday && estimateMin > 0 && estimateMin > remainingMin;
  const capacityHint =
    remainingMin <= 0 ? "今天到 23:00 了，排不下" : `今天只剩 ${fmtEstimate(remainingMin)}，可能排不下`;

  const plannedCount = all.filter((t) => !!t.plannedDate || !!t.dueDate).length;

  const kw = deferredQuery.trim();
  // 换搜索词 / 排序 / tab 时回到第一屏，避免「显示更多」的旧进度串到新结果
  useEffect(() => setAllLimit(ALL_CHUNK), [kw, sort, tab]);
  const remindersShown = alarms.filter((a) => !kw || a.title.includes(kw));
  const todayRemindersShown = todayReminders.filter((a) => !kw || a.title.includes(kw));
  const matches = (t: Task) =>
    !kw ||
    t.text.includes(kw) ||
    (t.note ?? "").includes(kw) ||
    (t.tags ?? []).some((tag) => tag.includes(kw)) ||
    (t.checklist ?? []).some((it) => it.text.includes(kw)) ||
    (c.getSlot(t.categoryId ?? "")?.name ?? "").includes(kw);
  const sorted = (tasks: Task[]) => {
    const out = tasks.filter(matches);
    if (sort === "estimate") {
      out.sort((a, b) => (b.estimateMin ?? -1) - (a.estimateMin ?? -1));
    } else if (sort === "created") {
      out.sort((a, b) => b.createdAt - a.createdAt);
    }
    return out;
  };
  const inboxShown = sorted(inbox);
  const plannedShown = sorted(planned);
  const carriedShown = sorted(carried);
  const doneTodayShown = sorted(doneToday);
  const doneAllShown = sorted(doneAll);
  const shownDoneAll = doneAllShown.slice(0, doneLimit);

  const groups = [
    ...c.slots.map((s) => ({ key: s.id, name: s.name, accent: s.accent, tasks: sorted(c.tasksForCategory(s.id)) })),
    { key: "__none__", name: "未分类", accent: "var(--text-dim)", tasks: sorted(c.tasksForCategory(null)) },
  ].filter((g) => g.tasks.length);

  /** 「全部」tab 的总行数；一次只挂 allLimit 行，其余折叠到「再显示」后面 */
  const openTotal = groups.reduce((s, g) => s + g.tasks.length, 0);
  let allBudget = allLimit;

  const empty = (msg: string) => (
    <div className="task-empty">
      <span>{msg}</span>
    </div>
  );

  const list = (tasks: Task[]) => (
    <div className="task-list">
      {tasks.map((t) => <TaskRow key={t.id} task={t} variant="full" nowMs={nowMs} />)}
    </div>
  );

  const reminderRow = (a: Alarm) =>
    editingAlarmId === a.id ? (
      <AlarmEditor
        key={a.id}
        alarm={a}
        onSave={(title, minute, repeat) => {
          c.updateAlarm(a.id, { title, minute, repeat });
          setEditingAlarmId(null);
        }}
        onCancel={() => setEditingAlarmId(null)}
      />
    ) : (
      <div key={a.id} className={`task-row alarm-row${a.enabled ? "" : " off"}`}>
        <span className="alarm-row-bell" title="提醒（只响，不记时）">🔔</span>
        <b className="alarm-row-time mono">{minutesToAlarmTime(a.minute)}</b>
        <span className="alarm-row-title" title={`${a.title}（提醒不能点击计时）`}>{a.title}</span>
        <span className="alarm-row-repeat">{describeAlarmRepeat(a.repeat)}</span>
        {a.pendingAt != null && <span className="alarm-row-pending">待处理</span>}
        <button className="mini" onClick={() => setEditingAlarmId(a.id)}>改</button>
        <button className="mini" onClick={() => c.updateAlarm(a.id, { enabled: !a.enabled })}>
          {a.enabled ? "关闭" : "开启"}
        </button>
        <button className="mini" onClick={() => c.removeAlarm(a.id)}>删</button>
      </div>
    );

  const todayReminderGroup = todayRemindersShown.length > 0 && (
    <div className="task-reminder-group">
      <div className="task-group-head">
        <i style={{ background: "var(--accent-amber-text)" }} />
        今日提醒
        <span>{todayRemindersShown.length}</span>
      </div>
      {todayRemindersShown.map(reminderRow)}
    </div>
  );

  const todayContent = plannedShown.length || doneTodayShown.length || carriedShown.length || todayRemindersShown.length ? (
    <>
      {todayReminderGroup}
      {carriedShown.length > 0 && (
        <div className="task-carry-group">
          <div className="task-group-head warn">
            <i style={{ background: "var(--accent-amber-text)" }} />
            逾期未做
            <span>{carriedShown.length}</span>
          </div>
          {list(carriedShown)}
        </div>
      )}
      {plannedShown.length ? list(plannedShown) : carriedShown.length || todayRemindersShown.length ? null : (
        <div className="task-empty"><span>{kw ? "没有匹配的今日任务。" : "今天的计划都完成了。"}</span></div>
      )}
      {doneTodayShown.length > 0 && (
        <button className="mini task-done-toggle" onClick={() => setShowDone((v) => !v)}>
          {showDone ? "收起已完成" : `已完成 ${doneTodayShown.length}`}
        </button>
      )}
      {showDone && doneTodayShown.map((t) => (
        <DoneTaskRow key={t.id} task={t} today={todayKey} />
      ))}
    </>
  ) : empty(kw ? "没有匹配的任务。" : "今天还没有计划。给收件箱里的任务点「今天」，或在输入时写 14:00 / 明天 9:00。");

  const remindersContent = remindersShown.length ? (
    <div className="task-groups">
      <div className="task-group">
        <div className="task-group-head">
          <i style={{ background: "var(--accent-amber-text)" }} />
          提醒
          <span>{remindersShown.length}</span>
        </div>
        {remindersShown.map(reminderRow)}
        <div className="task-empty hint">提醒只会在到点时响，不能点击开始计时；新建可在上方输入 *14:30 起来走走。</div>
      </div>
    </div>
  ) : empty(kw ? "没有匹配的提醒。" : "还没有提醒。在上方输入 *14:30 起来走走，或到设置里添加。");

  const content = variant === "today" ? todayContent : tab === "inbox" ? (
    inboxShown.length ? list(inboxShown) : empty(kw ? "收件箱没有匹配任务。" : "收件箱是空的。在上方输入框写一件事，回车就先放这里。")
  ) : tab === "today" ? (
    todayContent
  ) : tab === "plan" ? (
    <PlanView date={date} capacityMin={capacityMin} />
  ) : tab === "reminders" ? (
    remindersContent
  ) : tab === "all" ? (
    <div className="task-groups">
      {groups.map((g) => {
        // 分块挂载：预算用完就折叠，避免上千行 TaskRow 一次进场
        const take = Math.max(0, Math.min(allBudget, g.tasks.length));
        allBudget -= take;
        if (!take) return null;
        return (
          <div key={g.key} className="task-group">
            <div className="task-group-head"><i style={{ background: g.accent }} />{g.name}<span>{g.tasks.length}</span></div>
            {list(g.tasks.slice(0, take))}
          </div>
        );
      })}
      {openTotal > allLimit && (
        <button className="mini task-done-more" onClick={() => setAllLimit((n) => n + ALL_CHUNK)}>
          还有 {openTotal - allLimit} 条，再显示 {Math.min(ALL_CHUNK, openTotal - allLimit)} 条
        </button>
      )}
      {doneAllShown.length > 0 && (
        <div className="task-done-group">
          <button className="mini task-done-toggle" onClick={() => setShowDoneAll((v) => !v)}>
            {showDoneAll ? "收起已完成" : `已完成 ${doneAllShown.length}`}
          </button>
          {showDoneAll && (
            <>
              <div className="task-list">
                {shownDoneAll.map((t) => <DoneTaskRow key={t.id} task={t} showDate today={todayKey} />)}
              </div>
              {shownDoneAll.length < doneAllShown.length && (
                <button className="mini task-done-more" onClick={() => setDoneLimit((n) => n + 50)}>
                  再显示 50 条
                </button>
              )}
            </>
          )}
        </div>
      )}
      {!groups.length && !doneAllShown.length && empty(kw ? "没有匹配的任务。" : "还没有任务。")}
    </div>
  ) : empty("还没有任务。");

  return (
    <section ref={panelRef} className={`task-panel${variant === "today" ? " task-panel-today" : ""}`} aria-label={variant === "today" ? "今日计划" : "任务"}>
      <div className="task-panel-head">
        <div className="task-panel-title">
          {variant === "today" ? "今日计划" : "任务"}
          <span className="muted">
            {variant === "today"
              ? todayCount
                ? `${todayCount} 条待办${carried.length ? ` · 逾期 ${carried.length}` : ""}${todayReminders.length ? ` · 提醒 ${todayReminders.length}` : ""}${estimateMin > 0 ? ` · 预计 ${fmtEstimate(estimateMin)}` : ""}${actualMs >= 60000 ? ` · 实际 ${fmtActualMs(actualMs)}` : ""}`
                : todayReminders.length ? `${todayReminders.length} 条提醒` : "今天没有计划"
              : tab === "plan"
                ? `已排期 ${plannedCount} 项${carried.length ? ` · 逾期 ${carried.length}` : ""}`
                : tab === "reminders"
                  ? `共 ${alarms.length} 条提醒${activeReminderCount < alarms.length ? ` · 已关闭 ${alarms.length - activeReminderCount}` : ""}`
                  : [
                    `收件箱 ${inbox.length} · 今日 ${planned.length} · 全部 ${all.length}`,
                    carried.length ? ` · 逾期 ${carried.length}` : "",
                    estimateMin > 0 ? ` · 预计合计 ${fmtEstimate(estimateMin)}` : "",
                    actualMs >= 60000 ? ` · 实际 ${fmtActualMs(actualMs)}` : "",
                    planned.length ? ` · 下一件 ${fmtPlanMin(planned[0].plannedMin) || "今天"} ${planned[0].text}` : "",
                  ].join("")}
          </span>
          {overbooked && <span className="task-cap" title={`今天到 23:00 还剩 ${fmtEstimate(remainingMin) || "0m"}`}>⚠ {capacityHint}</span>}
        </div>
        <div className="task-panel-tools">
          {variant === "grid" && (
            <button className="mini" onClick={() => setOpen((v) => !v)}>{open ? "收起" : "展开"}</button>
          )}
        </div>
      </div>

      {variant === "grid" && (
        <div className="task-tabs">
          <button className={tab === "inbox" ? "on" : ""} onClick={() => { setTab("inbox"); setOpen(true); }}>收件箱 {inbox.length}</button>
          <button className={tab === "today" ? "on" : ""} onClick={() => { setTab("today"); setOpen(true); }}>今日计划 {planned.length}</button>
          <button className={tab === "plan" ? "on" : ""} onClick={() => { setTab("plan"); setOpen(true); }}>计划 {plannedCount}</button>
          <button className={tab === "reminders" ? "on" : ""} onClick={() => { setTab("reminders"); setOpen(true); }}>提醒 {activeReminderCount}</button>
          <button className={tab === "all" ? "on" : ""} onClick={() => { setTab("all"); setOpen(true); }}>全部 {all.length}</button>
        </div>
      )}

      {open && variant === "grid" && onboarding && c.tasks.length === 0 && (
        <div className="task-onboard">
          <div>
            <b>第一次用？三步开始</b>
            <span>① 在上方输入框写任务并按 F2 / 回车　② 点方块开始计时　③ 右滑方块补工作备注</span>
          </div>
          <button
            className="mini"
            onClick={() => {
              setOnboarding(false);
              void setOnboarded().catch(() => {});
            }}
          >
            知道了
          </button>
        </div>
      )}

      {open && (
        <>
          {tab !== "plan" && (
            <div className="task-search-row">
              <input
                className="search"
                type="search"
                placeholder="搜索任务、标签、清单项、备注或分类…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <select className="input" value={sort} onChange={(e) => setSort(e.target.value as typeof sort)} title="排序方式">
                <option value="smart">默认顺序</option>
                <option value="estimate">估时优先</option>
                <option value="created">最近创建</option>
              </select>
            </div>
          )}
          <div className={`task-panel-body${variant === "grid" && tab === "plan" ? " plan" : ""}`}>
            {content}
          </div>
        </>
      )}
    </section>
  );
});
