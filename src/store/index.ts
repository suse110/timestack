import { TimeStackCore } from "../core/TimeStackCore";
import { emptySnapshot } from "../core/defaults";
import { demoSnapshot } from "../core/demo";
import { OWNER_ID } from "../account";
import { Snapshot } from "../core/types";

/**
 * 存储适配层。浏览器里跑原型用 localStorage；打包成 Tauri 后走 Rust 的 SQLite。
 * 每个账号一个独立库；核心状态机完全不知道数据存在哪。
 */
export interface Repo {
  /** rev：库的版本号（只有 SQLite 后端有）；之后每次保存都基于它 */
  load(): Promise<{ snapshot: Snapshot | null; rev: number | null; recovered?: DbRecovered | null }>;
  /**
   * deletedSegmentIds：自上次保存以来被删掉的片段；force：恢复/清空这类「故意覆盖」的写入；
   * baseRev：这次写入基于哪个库版本（后端发现库里版本变了就拒绝）。返回写入后的库版本。
   */
  save(
    snapshot: Snapshot,
    deletedSegmentIds: string[],
    force: boolean,
    baseRev: number | null,
  ): Promise<number | null>;
}

/** 启动自愈：库损坏时后端自动从备份重建，这里带回用了哪份备份、坏文件挪到了哪 */
export interface DbRecovered {
  file: string;
  createdMs: number;
  corruptFile: string;
}

const LS_KEY = "timestack.snapshot.v1";
/** 攒批写库的时间：越短，异常退出时丢得越少 */
const PERSIST_DEBOUNCE_MS = 100;
/** 只改了方块滚轮位置 / 挂起栈这类非 segments 数据时，用长防抖，
 *  避免每 100ms 就把 10w 条 segments 序列化一遍堵主线程 */
const PERSIST_IDLE_DEBOUNCE_MS = 3000;
/** 后端拒绝「基于旧版本」的保存时，错误信息带这个前缀 */
const STALE_PREFIX = "STALE:";

class MemoryRepo implements Repo {
  async load(): Promise<{ snapshot: Snapshot | null; rev: number | null }> {
    return { snapshot: null, rev: null };
  }
  async save(): Promise<number | null> {
    return null;
  }
}

class LocalStorageRepo implements Repo {
  private key: string;
  constructor(accountId: string) {
    this.key = `${LS_KEY}.${accountId}`;
  }
  async load(): Promise<{ snapshot: Snapshot | null; rev: number | null }> {
    try {
      const raw = localStorage.getItem(this.key);
      return { snapshot: raw ? (JSON.parse(raw) as Snapshot) : null, rev: null };
    } catch {
      return { snapshot: null, rev: null };
    }
  }
  async save(snapshot: Snapshot, deletedSegmentIds: string[] = []): Promise<number | null> {
    // tasks / alarms / segments 可能被增量机制省略：从上次存档里补回来，避免丢数据
    let prev: Snapshot | null = null;
    try {
      prev = JSON.parse(localStorage.getItem(this.key) || "null") as Snapshot | null;
    } catch {
      /* 旧档读不出就不补，至少别让 save 抛错 */
    }
    if (prev) {
      if (snapshot.tasks === undefined) snapshot.tasks = prev.tasks;
      if (snapshot.alarms === undefined) snapshot.alarms = prev.alarms;
      // segments 增量：旧档打底，用这次的片段覆盖，再删掉明确删除的 id
      const byId = new Map((prev.segments ?? []).map((s) => [s.id, s] as const));
      for (const seg of snapshot.segments) byId.set(seg.id, seg);
      for (const id of deletedSegmentIds) byId.delete(id);
      snapshot.segments = [...byId.values()].sort((a, b) => a.startMs - b.startMs);
    }
    localStorage.setItem(this.key, JSON.stringify(snapshot));
    return null;
  }
}

/** Tauri 环境下由 Rust 侧的 SQLite 持久化；accountId 决定打开哪个库 */
class TauriRepo implements Repo {
  private invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  private accountId: string;
  constructor(accountId: string, invoke: NonNullable<TauriRepo["invoke"]>) {
    this.accountId = accountId;
    this.invoke = invoke;
  }
  async load(): Promise<{ snapshot: Snapshot | null; rev: number | null; recovered?: DbRecovered | null }> {
    const res = await this.invoke<{ rev: number; snapshot: Snapshot | null; recovered?: DbRecovered | null }>("db_load", {
      accountId: this.accountId,
    });
    return {
      snapshot: res?.snapshot ?? null,
      rev: typeof res?.rev === "number" ? res.rev : null,
      recovered: res?.recovered ?? null,
    };
  }
  async save(
    snapshot: Snapshot,
    deletedSegmentIds: string[],
    force: boolean,
    baseRev: number | null,
  ): Promise<number | null> {
    return await this.invoke<number>("db_save", {
      accountId: this.accountId,
      snapshot,
      deletedSegmentIds,
      force,
      baseRev,
      // 自动备份按本地日期保留，偏移量由前端给
      tzOffsetMin: new Date().getTimezoneOffset(),
    });
  }
}

export const core = new TimeStackCore();

let repo: Repo = new MemoryRepo();
let knownSegmentIds = new Set<string>();
let saveTimer: number | undefined;
/** 上次成功写库时的 segmentsEpoch；用来判断这次保存是不是只改了非 segments 数据 */
let lastSavedSegmentsEpoch = 0;
let lastSavedTasksEpoch = 0;
let lastSavedAlarmsEpoch = 0;
/** 上次成功写库时的 active/stack 内容签名：计时开始/改名/备注这类改动也要及时落盘 */
let lastSavedRuntimeSig = "";
function runtimeSig(s: Pick<Snapshot, "active" | "stack">): string {
  return JSON.stringify([s.active, s.stack]);
}
let lastError: string | null = null;
/** 演示模式：只写内存，绝不把演示数据落进真实账号库 */
let demoMode = false;
let subscribed = false;
/**
 * 保险栓：只有成功读完库之后才允许写库。
 * 没读完（启动中 / 读库失败）时内存是空的，这时写库会把真实数据整份覆盖掉。
 */
let loaded = false;
/** 写库串行队列：同一时刻只有一次写库在飞，保证最后落库的永远是最新的状态 */
let chain: Promise<unknown> = Promise.resolve();
let errorListener: ((msg: string | null) => void) | null = null;
/** 本窗口的保存基于哪个库版本；写成功后推进到后端返回的新版本 */
let baseRev: number | null = null;
/** 库被别处改过（后端拒绝了基于旧版本的保存）：停止自动保存，等用户重新载入 */
let stale = false;
/** 初始化序号：后发起的初始化作废先发起的 */
let initSeq = 0;

/** 持久化失败的提示（例如数据库目录不可写），UI 会显示出来 */
export function getStorageError(): string | null {
  return lastError;
}

/** 库被别处改过、已停止保存：重新载入最新数据后才能继续保存 */
export function isStale(): boolean {
  return stale;
}

/** 订阅保存失败提示（会立即回调一次当前值），返回取消订阅函数 */
export function onStorageError(fn: (msg: string | null) => void): () => void {
  errorListener = fn;
  fn(lastError);
  return () => {
    if (errorListener === fn) errorListener = null;
  };
}

function setError(msg: string | null) {
  lastError = msg;
  errorListener?.(msg);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 库里没有方块 ≠ 新用户：还有任务/记录/提醒时保留数据，只补默认方块。
 * 旧逻辑在这里直接换成空快照，是「计划内容丢失」的第二环。
 */
export function normalizeSnapshot(snapshot: Snapshot | null): Snapshot {
  if (!snapshot) return emptySnapshot();
  const slots = Array.isArray(snapshot.slots) ? snapshot.slots : [];
  if (slots.length > 0) return { ...snapshot, slots };
  const hasData =
    (snapshot.tasks?.length ?? 0) > 0 ||
    (snapshot.segments?.length ?? 0) > 0 ||
    (snapshot.alarms?.length ?? 0) > 0 ||
    (snapshot.stack?.length ?? 0) > 0 ||
    !!snapshot.active;
  return hasData ? { ...snapshot, slots: emptySnapshot().slots } : emptySnapshot();
}

export async function initStore(
  accountId: string = OWNER_ID,
  demo = false,
): Promise<{ mode: "tauri" | "localStorage" | "demo"; sanitizeNotes: string[]; recovered?: DbRecovered | null }> {
  // 切换演示 / 真实账号时，先清掉上一个库的待保存任务，避免把演示快照写进真实库
  if (saveTimer !== undefined) {
    window.clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  // 先关保险栓：读完新库之前一律不写库
  loaded = false;
  stale = false;
  demoMode = demo;
  const seq = ++initSeq;
  if (demo) {
    repo = new MemoryRepo();
  } else if ("__TAURI_INTERNALS__" in window) {
    const { invoke } = await import("@tauri-apps/api/core");
    repo = new TauriRepo(accountId, invoke);
  } else {
    repo = new LocalStorageRepo(accountId);
  }
  // 读库失败会直接抛出：repo 已经换成真实库，但 loaded 仍是 false，不会写库
  const { snapshot, rev, recovered } = demo
    ? { snapshot: demoSnapshot(), rev: null, recovered: null }
    : await repo.load();
  // 读库期间又发起了新的初始化（开发模式会连着发起两次）：这次作废，不碰任何状态。
  // 否则上一次初始化已经打开保险栓，这次读到的内容会被当成「有变化」又写回库里。
  if (seq !== initSeq) {
    return {
      mode: demo ? "demo" : repo instanceof TauriRepo ? "tauri" : "localStorage",
      sanitizeNotes: [],
      recovered: null,
    };
  }
  baseRev = rev;
  // 读库成功：上一次（比如被拒绝的保存）留下的报错不再成立
  setError(null);
  core.load(normalizeSnapshot(snapshot));
  knownSegmentIds = new Set(core.segments.map((s) => s.id));
  if (!demo && "__TAURI_INTERNALS__" in window) {
    void import("@tauri-apps/api/core")
      .then(({ invoke }) =>
        invoke("attachment_cleanup", { accountId }),
      )
      .catch(() => {});
  }
  if (!subscribed) {
    core.subscribe(schedulePersist);
    subscribed = true;
  }
  loaded = true;
  lastSavedSegmentsEpoch = core.segmentsEpoch;
  lastSavedTasksEpoch = core.tasksEpoch;
  lastSavedAlarmsEpoch = core.alarmsEpoch;
  lastSavedRuntimeSig = runtimeSig(core);
  return {
    mode: demo ? "demo" : repo instanceof TauriRepo ? "tauri" : "localStorage",
    // 启动自愈修了什么（重复/无效片段、失效挂起、异常时间），让 UI 提示一句
    sanitizeNotes: core.sanitizeNotes.slice(),
    recovered: recovered ?? null,
  };
}

function schedulePersist() {
  if (demoMode || !loaded || stale) return;
  if (saveTimer !== undefined) return;
  // segments / tasks / alarms / 当前计时与挂起栈都没变（只是滚了滚轮 / 切了子项）→ 长防抖
  const dataChanged =
    core.segmentsEpoch !== lastSavedSegmentsEpoch ||
    core.tasksEpoch !== lastSavedTasksEpoch ||
    core.alarmsEpoch !== lastSavedAlarmsEpoch ||
    runtimeSig(core) !== lastSavedRuntimeSig;
  const delay = dataChanged ? PERSIST_DEBOUNCE_MS : PERSIST_IDLE_DEBOUNCE_MS;
  saveTimer = window.setTimeout(() => void persistNow(), delay);
}

async function writeOnce(force: boolean): Promise<string | null> {
  if (demoMode || !loaded) return null;
  // 库已被别处改过：不硬写，等用户重新载入（恢复备份是故意覆盖，不受此限）
  if (stale && !force) return lastError;
  const snapshot = core.toSnapshot();
  const runtimeSignature = runtimeSig(snapshot);
  // 记下这次快照对应的版本：写库期间可能又有新改动，不能把它们当成已保存
  const segEpochAtSave = core.segmentsEpoch;
  const tasksEpochAtSave = core.tasksEpoch;
  const alarmsEpochAtSave = core.alarmsEpoch;
  const allIds = new Set(snapshot.segments.map((s) => s.id));
  const deleted = [...knownSegmentIds].filter((id) => !allIds.has(id));
  // 增量：只发变脏的 segments；null 表示全量重发（load / 大范围编辑后第一次存盘）
  const dirty = core.getDirtySegments();
  if (dirty !== null) snapshot.segments = dirty;
  // TODO: Rust 重编（sync_table 收到 None 跳过整表）后取消注释，进一步省 IPC
  // if (tasksEpochAtSave === lastSavedTasksEpoch) delete snapshot.tasks;
  // if (alarmsEpochAtSave === lastSavedAlarmsEpoch) delete snapshot.alarms;
  try {
    const rev = await repo.save(snapshot, deleted, force, baseRev);
    // 只有写成功才推进基线：失败时删除清单留给下一次重试
    knownSegmentIds = allIds;
    baseRev = rev ?? baseRev;
    lastSavedSegmentsEpoch = segEpochAtSave;
    lastSavedTasksEpoch = tasksEpochAtSave;
    lastSavedAlarmsEpoch = alarmsEpochAtSave;
    lastSavedRuntimeSig = runtimeSignature;
    // 写库期间 segments 没再变才清脏标记；否则保留，下一轮补发
    if (core.segmentsEpoch === segEpochAtSave) core.clearDirtySegments();
    stale = false;
    setError(null);
    // 写库期间又有新改动：立刻安排下一轮（此时旧的防抖计时器可能已被 persistNow 清掉）
    if (
      core.segmentsEpoch !== segEpochAtSave ||
      core.tasksEpoch !== tasksEpochAtSave ||
      core.alarmsEpoch !== alarmsEpochAtSave ||
      runtimeSig(core) !== runtimeSignature
    ) {
      schedulePersist();
    }
    return null;
  } catch (e) {
    const raw = errText(e);
    const hitStale = raw.startsWith(STALE_PREFIX);
    const msg = hitStale ? raw.slice(STALE_PREFIX.length) : raw;
    if (hitStale) stale = true;
    setError(msg);
    return msg;
  }
}

/** 自上次成功写库以来有没有真的变化（退出/关窗时用来跳过没必要的写入） */
function hasUnsavedChanges(): boolean {
  // 启动自愈改过片段时 dirty 是 null（要求全量重发）：这种情况也必须写
  const dirty = core.getDirtySegments();
  if (dirty === null || dirty.length > 0) return true;
  return (
    core.segmentsEpoch !== lastSavedSegmentsEpoch ||
    core.tasksEpoch !== lastSavedTasksEpoch ||
    core.alarmsEpoch !== lastSavedAlarmsEpoch ||
    runtimeSig(core) !== lastSavedRuntimeSig
  );
}

/**
 * 立刻写库（串行排队，后写的永远是最新的）。
 * 返回错误信息，成功返回 null；演示模式或还没读完库时直接返回 null（不写）。
 * force 仅用于「从备份恢复」这类故意覆盖的写入。
 */
export function persistNow(force = false): Promise<string | null> {
  if (saveTimer !== undefined) {
    window.clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  if (demoMode || !loaded) return Promise.resolve(null);
  // 没有改动就不写：点托盘「退出」时这一步能立刻回执，不用白等一次存盘
  if (!force && !hasUnsavedChanges()) return Promise.resolve(null);
  const run = chain.then(() => writeOnce(force));
  chain = run.catch(() => {});
  return run;
}

window.addEventListener("beforeunload", () => void persistNow());
window.addEventListener("pagehide", () => void persistNow());
