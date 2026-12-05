import { TimeStackCore } from "../core/TimeStackCore";
import { emptySnapshot } from "../core/defaults";
import { OWNER_ID } from "../account";
import { Snapshot } from "../core/types";

/**
 * 存储适配层。浏览器里跑原型用 localStorage；打包成 Tauri 后走 Rust 的 SQLite。
 * 每个账号一个独立库；核心状态机完全不知道数据存在哪。
 */
export interface Repo {
  load(): Promise<Snapshot | null>;
  /** deletedSegmentIds：自上次保存以来被删掉的片段 */
  save(snapshot: Snapshot, deletedSegmentIds: string[]): Promise<void>;
}

const LS_KEY = "timestack.snapshot.v1";

class MemoryRepo implements Repo {
  async load(): Promise<Snapshot | null> {
    return null;
  }
  async save(): Promise<void> {}
}

class LocalStorageRepo implements Repo {
  private key: string;
  constructor(accountId: string) {
    this.key = `${LS_KEY}.${accountId}`;
  }
  async load(): Promise<Snapshot | null> {
    try {
      const raw = localStorage.getItem(this.key);
      return raw ? (JSON.parse(raw) as Snapshot) : null;
    } catch {
      return null;
    }
  }
  async save(snapshot: Snapshot): Promise<void> {
    localStorage.setItem(this.key, JSON.stringify(snapshot));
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
  async load(): Promise<Snapshot | null> {
    return this.invoke<Snapshot | null>("db_load", { accountId: this.accountId });
  }
  async save(snapshot: Snapshot, deletedSegmentIds: string[]): Promise<void> {
    await this.invoke("db_save", { accountId: this.accountId, snapshot, deletedSegmentIds });
  }
}

export const core = new TimeStackCore();

let repo: Repo = new MemoryRepo();
let knownSegmentIds = new Set<string>();
let saveTimer: number | undefined;
let lastError: string | null = null;

/** 持久化失败的提示（例如数据库目录不可写），UI 会显示出来 */
export function getStorageError(): string | null {
  return lastError;
}

export async function initStore(
  accountId: string = OWNER_ID,
): Promise<{ mode: "tauri" | "localStorage"; sanitizeNotes: string[] }> {
  if ("__TAURI_INTERNALS__" in window) {
    const { invoke } = await import("@tauri-apps/api/core");
    repo = new TauriRepo(accountId, invoke);
  } else {
    repo = new LocalStorageRepo(accountId);
  }
  const snapshot = await repo.load();
  // 数据库里还没有方块（首次使用或旧版本从未保存成功）时，用默认模板兜底
  core.load(snapshot && snapshot.slots.length > 0 ? snapshot : emptySnapshot());
  knownSegmentIds = new Set(core.segments.map((s) => s.id));
  core.subscribe(schedulePersist);
  return {
    mode: repo instanceof TauriRepo ? "tauri" : "localStorage",
    // 启动自愈修了什么（重复/无效片段、失效挂起、异常时间），让 UI 提示一句
    sanitizeNotes: core.sanitizeNotes.slice(),
  };
}

function schedulePersist() {
  if (saveTimer !== undefined) return;
  saveTimer = window.setTimeout(() => void persistNow(), 250);
}

export async function persistNow(): Promise<void> {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  const snapshot = core.toSnapshot();
  const current = new Set(snapshot.segments.map((s) => s.id));
  const deleted = [...knownSegmentIds].filter((id) => !current.has(id));
  knownSegmentIds = current;
  try {
    await repo.save(snapshot, deleted);
    lastError = null;
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e);
  }
}

window.addEventListener("beforeunload", () => void persistNow());
