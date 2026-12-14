// 存储层回归测试：node scripts/store-smoke.mjs
// 覆盖「数据安全」止血项：没读完库不许写库、读库失败不静默、空方块不丢任务、保存失败要上报。
import { build } from "vite";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";

const root = process.cwd().replace(/\\/g, "/");
const dir = mkdtempSync(join(tmpdir(), "timestack-store-"));
const entry = join(dir, "entry.ts");
writeFileSync(
  entry,
  `export * from "${root}/src/store/index";
   export * from "${root}/src/core/defaults";`,
);
await build({
  logLevel: "error",
  build: {
    outDir: dir,
    lib: { entry, formats: ["es"], fileName: "store" },
    rollupOptions: { output: { inlineDynamicImports: true } },
    minify: false,
    emptyOutDir: false,
  },
});
const built = readdirSync(dir).find((f) => /^store\.(m?js)$/.test(f));

// —— 浏览器环境替身：必须在 import 存储模块之前装好（模块顶层就注册了卸载监听）——
const ls = new Map();
let failWrites = false;
globalThis.localStorage = {
  getItem: (k) => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => {
    if (failWrites) throw new Error("磁盘已满");
    ls.set(k, String(v));
  },
  removeItem: (k) => ls.delete(k),
};
const listeners = [];
globalThis.window = {
  addEventListener: (type, fn) => listeners.push({ type, fn }),
  removeEventListener: () => {},
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

const m = await import(pathToFileURL(join(dir, built)).href);
const KEY = "timestack.snapshot.v1.owner";
const readSaved = () => JSON.parse(ls.get(KEY) || "null");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${extra ? "  (" + extra + ")" : ""}`);
  if (!cond) failed++;
};

// 1. 保险栓：还没 initStore（没读完库）时，任何保存都不得写库
const early = await m.persistNow();
check("未读完库时 persistNow 不写库", early === null && ls.size === 0);

// 2. normalizeSnapshot：空库 → 默认方块
const fresh = m.normalizeSnapshot(null);
check("空库补默认方块", fresh.slots.length === m.emptySnapshot().slots.length && fresh.tasks.length === 0);

// 3. normalizeSnapshot：没有方块但有任务 → 保留任务，只补默认方块（旧的丢数据点）
const orphan = m.normalizeSnapshot({
  slots: [],
  tasks: [{ id: "t1", text: "别丢我", done: false }],
  alarms: [],
  segments: [{ id: "s1" }],
  active: null,
  stack: [],
  sessionSeq: 0,
});
check(
  "没有方块但有任务时保留任务",
  orphan.tasks.length === 1 && orphan.tasks[0].text === "别丢我" && orphan.slots.length === m.emptySnapshot().slots.length,
);

// 4. normalizeSnapshot：有方块 → 原样
const normal = { slots: [{ id: "dev" }], tasks: [], alarms: [], segments: [], active: null, stack: [], sessionSeq: 3 };
check("有方块时原样返回", m.normalizeSnapshot(normal).slots.length === 1 && m.normalizeSnapshot(normal).sessionSeq === 3);

// 5. 读库失败：必须抛出，且之后依然不许写库（这正是「空内存覆盖真实数据」的入口）
globalThis.window.__TAURI_INTERNALS__ = {};
let loadErr = null;
try {
  await m.initStore("owner");
} catch (e) {
  loadErr = e;
}
check("读库失败会抛出而不是静默", loadErr !== null, loadErr ? String(loadErr).slice(0, 60) : "没有抛错");
const afterFail = await m.persistNow();
check("读库失败后 persistNow 仍然不写库", afterFail === null && ls.size === 0);
delete globalThis.window.__TAURI_INTERNALS__;

// 6. 正常读库 → 可以写库
const boot = await m.initStore("owner");
check("正常读库返回 localStorage 模式", boot.mode === "localStorage");
m.core.addTask({ text: "回归测试任务A" });
const e1 = await m.persistNow();
const saved1 = readSaved();
check("加载后改动能写库", e1 === null && !!saved1 && saved1.tasks.some((t) => t.text === "回归测试任务A"));

// 7. 保存失败：返回错误 + 订阅回调 + 之后恢复
// （persistNow 现在会跳过「没有任何改动」的写入，所以每次重试前先制造一个改动）
const seen = [];
const off = m.onStorageError((msg) => seen.push(msg));
failWrites = true;
m.core.addTask({ text: "失败重试的任务" });
const e2 = await m.persistNow();
check("保存失败返回错误并上报", typeof e2 === "string" && e2.length > 0 && m.getStorageError() === e2 && seen.includes(e2));
failWrites = false;
const e3 = await m.persistNow();
check("恢复后错误清空", e3 === null && m.getStorageError() === null);
off();

// 7.5 没有改动时直接跳过，不再白写一次（退出时不卡）
const eClean = await m.persistNow();
check("没有改动时跳过写库", eClean === null);

// 8. 连续保存串行：最终落库的是最新状态
m.core.addTask({ text: "回归测试任务B" });
const [p1, p2] = [m.persistNow(), m.persistNow()];
await Promise.all([p1, p2]);
const saved2 = readSaved();
check(
  "连续保存最终是最新状态",
  saved2.tasks.some((t) => t.text === "回归测试任务A") && saved2.tasks.some((t) => t.text === "回归测试任务B"),
);

// 9. 卸载兜底：注册了 beforeunload / pagehide，且已加载时会真的把改动写出去
const types = listeners.map((l) => l.type);
check("注册了卸载兜底监听", types.includes("beforeunload") && types.includes("pagehide"));
m.core.addTask({ text: "卸载时也要存下来" });
for (const l of listeners) if (l.type === "beforeunload") l.fn();
await sleep(50);
check("卸载兜底会写出未保存的改动", !!readSaved() && readSaved().tasks.some((t) => t.text === "卸载时也要存下来"));

// 10. SQLite 后端：保存带库版本号；版本对不上（库被别处改过）就拒绝，并暂停保存
let dbRev = 0;
let dbSnapshot = null;
let saves = 0;
let loads = 0;
globalThis.window.__TAURI_INTERNALS__ = {
  invoke: async (cmd, args) => {
    if (cmd === "db_load") {
      loads += 1;
      await sleep(20);
      return { rev: dbRev, snapshot: dbSnapshot };
    }
    if (cmd === "db_save") {
      if (!args.force && args.baseRev !== dbRev) {
        throw `STALE:库里数据已被别处修改（库版本 ${dbRev}，本窗口基于 ${args.baseRev}）`;
      }
      dbRev += 1;
      // 深拷贝：真实后端是序列化后落库，这里也不能留着对内存数组的引用
      dbSnapshot = JSON.parse(JSON.stringify(args.snapshot));
      saves += 1;
      return dbRev;
    }
    return null;
  },
};
const boot2 = await m.initStore("owner");
check("SQLite 后端读库返回 tauri 模式", boot2.mode === "tauri");
await sleep(250);
check("读完库不会触发写库", saves === 0 && dbRev === 0, `saves=${saves}`);
m.core.addTask({ text: "版本号测试" });
const e4 = await m.persistNow();
check(
  "带版本号保存成功并推进版本",
  e4 === null && dbRev === 1 && dbSnapshot.tasks.some((t) => t.text === "版本号测试"),
);

// 别处把库改了（版本前进），本窗口还按旧版本保存 → 后端拒绝
dbRev = 5;
m.core.addTask({ text: "不该写进去" });
const e5 = await m.persistNow();
check(
  "库版本对不上时保存被拒绝并暂停",
  typeof e5 === "string" && m.isStale() && !dbSnapshot.tasks.some((t) => t.text === "不该写进去"),
  JSON.stringify({ e5, stale: m.isStale(), rev: dbRev }),
);
const savesBefore = saves;
m.core.addTask({ text: "暂停期间不写" });
await m.persistNow();
await sleep(200);
check("暂停期间不再写库", saves === savesBefore);

// 重新载入（重新读库）后解除暂停，按新版本继续保存
await m.initStore("owner");
check("重新载入后解除暂停", !m.isStale());
m.core.addTask({ text: "重新载入后" });
const e6 = await m.persistNow();
check("重新载入后按新版本保存成功", e6 === null && dbRev === 6 && dbSnapshot.tasks.some((t) => t.text === "重新载入后"));

// 连着发起两次初始化（开发模式会这样）：先发起的那次作废，不会把读到的内容写回库
const savesBefore2 = saves;
await Promise.all([m.initStore("owner"), m.initStore("owner")]);
await sleep(250);
check("连续初始化两次也不会写库", loads === 4 && saves === savesBefore2 && dbRev === 6, `loads=${loads} saves=${saves}`);
delete globalThis.window.__TAURI_INTERNALS__;

// 增量 segments：localStorage 模式只会收到变脏的片段，存档时必须与旧档合并
{
  const incKey = "timestack.snapshot.v1.inc";
  const now = Date.now();
  const base = m.emptySnapshot();
  const slot = base.slots[0];
  const segA = {
    id: "SEG_A",
    startMs: now - 120 * 60_000,
    endMs: now - 60 * 60_000,
    slotId: slot.id,
    slotName: slot.name,
    itemName: "旧片段",
    sessionId: "S_INC",
    note: "",
  };
  base.segments = [segA];
  ls.set(incKey, JSON.stringify(base));
  await m.initStore("inc");
  check("增量测试：读到了旧片段", m.core.segments.length === 1 && m.core.segments[0].id === "SEG_A");
  const inc = m.core.insertSegment({
    startMs: now - 90 * 60_000,
    endMs: now - 30 * 60_000,
    slotId: slot.id,
    itemName: "增量补录",
  });
  const dirtyIds = (m.core.getDirtySegments() ?? []).map((s) => s.id);
  check("增量测试：只标脏新片段与被裁旧片段", dirtyIds.length === 2 && dirtyIds.includes("SEG_A") && dirtyIds.includes(inc.id));
  const eInc = await m.persistNow();
  const savedInc = JSON.parse(ls.get(incKey) || "null");
  check(
    "增量测试：存档合并旧片段且不丢数据",
    eInc === null && savedInc.segments.length === 2 && savedInc.segments.some((s) => s.id === "SEG_A" && s.endMs === now - 90 * 60_000),
    `segments=${savedInc?.segments?.length}`,
  );
  m.core.deleteSegment(inc.id);
  await m.persistNow();
  const savedAfterDelete = JSON.parse(ls.get(incKey) || "null");
  check("增量测试：删除后旧档同步删掉", savedAfterDelete.segments.length === 1 && savedAfterDelete.segments[0].id === "SEG_A");
}

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
