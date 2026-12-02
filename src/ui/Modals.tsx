import { useState, type ReactNode } from "react";
import { core } from "../store";
import { PALETTE, item } from "../core/defaults";
import { fmtClock, fmtDur } from "../core/format";
import { parseTasks, type ImportRow } from "../core/import";
import type { Slot } from "../core/types";
import { sfx } from "../core/sound";
import { useUi } from "./hooks";

export type ModalState =
  | { kind: "note"; segId: string }
  | { kind: "slot"; slotId: string | null }
  | { kind: "item"; slotId: string }
  | { kind: "import"; prefill?: string }
  | { kind: "gap"; startMs: number; endMs: number }
  | { kind: "template"; name: string | null; fromCurrent?: boolean; slots?: import("../core/types").Slot[] }
  | null;

function Modal({ title, desc, children, footer, saveText, onSave, wide }: {
  title: string;
  desc?: string;
  children: ReactNode;
  footer?: ReactNode;
  saveText: string;
  onSave: () => void | false;
  wide?: boolean;
}) {
  const ui = useUi();
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && ui.closeModal()}>
      <div className={`modal ${wide ? "wide" : ""}`}>
        <div className="modal-head">
          <span>{title}</span>
          <button className="mini" onClick={ui.closeModal}>
            ×
          </button>
        </div>
        {desc && <div className="modal-desc">{desc}</div>}
        <div className="modal-body">{children}</div>
        <div className="modal-foot">
          <div>{footer}</div>
          <div className="row">
            <button className="mini" onClick={ui.closeModal}>
              取消
            </button>
            <button className="primary" onClick={onSave}>
              {saveText}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function Modals({ state }: { state: ModalState }) {
  if (!state) return null;
  switch (state.kind) {
    case "note":
      return <NoteModal segId={state.segId} />;
    case "slot":
      return <SlotModal slotId={state.slotId} />;
    case "item":
      return <ItemModal slotId={state.slotId} />;
    case "import":
      return <ImportModal prefill={state.prefill} />;
    case "gap":
      return <GapModal startMs={state.startMs} endMs={state.endMs} />;
    case "template":
      return <TemplateModal name={state.name} fromCurrent={state.fromCurrent} slots={state.slots} />;
  }
}

interface TplTileDraft {
  name: string;
  itemsText: string;
}

/** 模板编辑器：可编辑任意模板（内置模板编辑后会保存为同名用户模板并优先生效） */
function TemplateModal({ name, fromCurrent, slots }: { name: string | null; fromCurrent?: boolean; slots?: import("../core/types").Slot[] }) {
  const ui = useUi();
  const source = slots ?? (fromCurrent ? core.slots : undefined);
  const [tplName, setTplName] = useState(name ?? "");
  const [tiles, setTiles] = useState<TplTileDraft[]>(() => {
    if (source?.length) return source.map((s) => ({ name: s.name, itemsText: s.items.map((it) => it.text).join("\n") }));
    return [{ name: "新方块", itemsText: "子项 1\n子项 2" }];
  });

  const update = (i: number, patch: Partial<TplTileDraft>) => {
    setTiles((ts) => ts.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  };

  return (
    <Modal
      wide
      title={name ? `编辑模板「${name}」` : "新建模板"}
      desc="每个方块一行名称 + 每行一条子项。保存为用户模板；若与内置模板同名，将优先使用你的版本。"
      saveText="保存模板"
      footer={
        <button
          className="mini"
          onClick={() => setTiles((ts) => [...ts, { name: `新方块 ${ts.length + 1}`, itemsText: "子项 1" }])}
        >
          ＋ 加一个方块
        </button>
      }
      onSave={() => {
        const n = tplName.trim();
        if (!n) {
          ui.toast("请填写模板名称");
          return false;
        }
        const slots = tiles
          .filter((t) => t.name.trim())
          .map((t, i) => {
            const p = PALETTE[i % PALETTE.length];
            const lines = t.itemsText.split("\n").map((s) => s.trim()).filter(Boolean);
            return {
              id: `tpl_${n}_${i}_${Math.random().toString(36).slice(2, 6)}`,
              name: t.name.trim(),
              accent: p.accent,
              accentBg: p.bg,
              isMajor: false,
              weeklyGoalMin: null,
              spread: "none" as const,
              items: (lines.length ? lines : [t.name.trim()]).map((text) => ({ id: `tpli_${Math.random().toString(36).slice(2, 8)}`, text, done: false, source: "manual" as const, createdAt: Date.now() })),
              index: 0,
            };
          });
        if (!slots.length) {
          ui.toast("至少保留一个有名字的方块");
          return false;
        }
        ui.saveUserTemplate({ name: n, slots });
        ui.toast(`已保存模板「${n}」（${slots.length} 个方块）`);
      }}
    >
      <label className="field">
        模板名称
        <input className="input" autoFocus value={tplName} onChange={(e) => setTplName(e.target.value)} placeholder="例如：工作日 / 休息日 / 备考周" />
      </label>
      <div className="tpl-edit-list">
        {tiles.map((t, i) => (
          <div key={i} className="tpl-edit-row">
            <div className="tpl-edit-head">
              <input className="input" value={t.name} onChange={(e) => update(i, { name: e.target.value })} placeholder="方块名" />
              {tiles.length > 1 && (
                <button className="mini danger" onClick={() => setTiles((ts) => ts.filter((_, j) => j !== i))}>
                  删
                </button>
              )}
            </div>
            <textarea className="textarea" value={t.itemsText} onChange={(e) => update(i, { itemsText: e.target.value })} placeholder="每行一条子项" />
          </div>
        ))}
      </div>
    </Modal>
  );
}

function NoteModal({ segId }: { segId: string }) {
  const ui = useUi();
  const live = segId === "ACTIVE";
  const seg = live ? null : core.segments.find((r) => r.id === segId);
  const init = live ? core.active?.note ?? "" : seg?.note ?? "";
  const name = live ? core.active?.itemName : seg?.itemName;
  const [val, setVal] = useState(init);

  return (
    <Modal
      title={`备注：${name ?? ""}`}
      desc={live ? "趁还记得，记一句关键上下文" : seg ? `${fmtClock(seg.startMs)}–${fmtClock(seg.endMs)}（${fmtDur(seg.endMs - seg.startMs)}）` : undefined}
      saveText="保存备注"
      onSave={() => {
        core.setNote(segId, val);
        ui.toast("备注已保存");
      }}
    >
      <input className="input" autoFocus value={val} onChange={(e) => setVal(e.target.value)} placeholder="例如：定位到 DMA 抢占根因，已验证" onKeyDown={(e) => e.key === "Enter" && core.setNote(segId, val)} />
    </Modal>
  );
}

const SAMPLE = `核心研发\t修复 I2C 超时重试死锁
核心研发\t补充驱动单元测试
方案文档\t整理 Q4 架构评审材料
会议同步\t下午 3 点硬件联调对齐会
学习充电\t精读 RTOS 调度器源码第 4 章`;

function ImportModal({ prefill }: { prefill?: string }) {
  const ui = useUi();
  const [raw, setRaw] = useState(prefill ?? "");
  const [rows, setRows] = useState<ImportRow[]>(() => (prefill ? parseTasks(prefill, core.slots) : []));

  const rebuild = (text: string) => {
    setRaw(text);
    setRows(parseTasks(text, core.slots));
  };

  return (
    <Modal
      wide
      title="导入任务到方块"
      desc="直接从 Excel / WPS / 飞书粘贴。支持两列「分类 + 任务」，或每行一条纯任务。导入的子项会排在对应方块最前。"
      saveText={`同步 ${rows.length} 条到方块`}
      onSave={() => {
        if (!rows.length) {
          ui.toast("没有可导入的任务");
          return false;
        }
        const created = new Map<string, string>();
        // 倒序插到最前，保持粘贴时的上下顺序
        for (let i = rows.length - 1; i >= 0; i--) {
          const r = rows[i];
          let id = r.targetSlotId;
          if (id.startsWith("__NEW__:")) {
            const name = id.slice(8);
            if (!created.has(name)) {
              const p = PALETTE[core.slots.length % PALETTE.length];
              created.set(name, core.addSlot({ name, accent: p.accent, accentBg: p.bg, items: [] }).id);
            }
            id = created.get(name)!;
          }
          core.addItem(id, r.task, { source: "import", toFront: true });
        }
        sfx.done();
        ui.toast(`已导入 ${rows.length} 条任务`);
      }}
      footer={
        <button className="mini" onClick={() => rebuild(SAMPLE)}>
          填入示例表格
        </button>
      }
    >
      <textarea className="textarea" value={raw} onChange={(e) => rebuild(e.target.value)} placeholder={"在这里 Ctrl+V 粘贴\n核心研发<Tab>排查 SPI DMA 丢包\n会议同步<Tab>需求评审会"} />
      <div className="imp-list">
        {rows.length === 0 && <span className="muted pad">粘贴后这里会显示每条任务将进入哪个方块</span>}
        {rows.map((r, i) => (
          <div key={i} className="imp-row">
            <select
              value={r.targetSlotId}
              onChange={(e) => {
                const next = [...rows];
                next[i] = { ...r, targetSlotId: e.target.value };
                setRows(next);
              }}
            >
              {r.targetSlotId.startsWith("__NEW__:") && <option value={r.targetSlotId}>＋ 新建「{r.category}」</option>}
              {core.slots.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <span className="imp-task">{r.task}</span>
          </div>
        ))}
      </div>
    </Modal>
  );
}

function GapModal({ startMs, endMs }: { startMs: number; endMs: number }) {
  const ui = useUi();
  const [slotId, setSlotId] = useState(core.slots[0]?.id ?? "");
  const [item, setItem] = useState(() => (core.slots[0] ? core.currentItem(core.slots[0]).text : ""));
  const [note, setNote] = useState("");
  return (
    <Modal
      title={`补录 ${fmtClock(startMs)}–${fmtClock(endMs)}`}
      desc={`这段 ${fmtDur(endMs - startMs)} 没有记录，直接补到某个方块：`}
      saveText="补录"
      onSave={() => {
        if (!item.trim()) return false;
        core.insertSegment({ startMs, endMs, slotId, itemName: item.trim(), note });
        sfx.done();
        ui.toast("已补录");
      }}
    >
      <select
        className="input"
        value={slotId}
        onChange={(e) => {
          setSlotId(e.target.value);
          const s = core.getSlot(e.target.value);
          if (s) setItem(core.currentItem(s).text);
        }}
      >
        {core.slots.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </select>
      <input className="input" value={item} onChange={(e) => setItem(e.target.value)} placeholder="事项名" />
      <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="备注（可选），例如：去吃午饭" />
    </Modal>
  );
}

/** 右键「快速新增一条子项」：只填一个名字，放到滚轮最前并选中 */
function ItemModal({ slotId }: { slotId: string }) {
  const ui = useUi();
  const slot = core.getSlot(slotId);
  const [text, setText] = useState("");
  const [toFront, setToFront] = useState(true);
  return (
    <Modal
      title={`给「${slot?.name ?? ""}」新增一条子项`}
      saveText="添加"
      onSave={() => {
        if (!text.trim()) return false;
        core.addItem(slotId, text, { toFront });
        sfx.done();
        ui.toast(`已添加到「${slot?.name}」`);
      }}
    >
      <input
        className="input"
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="输入具体任务名，回车确认"
        onKeyDown={(e) => {
          if (e.key === "Enter" && text.trim()) {
            core.addItem(slotId, text, { toFront });
            sfx.done();
            ui.closeModal();
          }
        }}
      />
      <label className="chk">
        <input type="checkbox" checked={toFront} onChange={(e) => setToFront(e.target.checked)} />
        放到滚轮最前并选中
      </label>
    </Modal>
  );
}

function SlotModal({ slotId }: { slotId: string | null }) {
  const ui = useUi();
  const slot = slotId ? core.getSlot(slotId) : undefined;
  const isNew = !slot;
  const [name, setName] = useState(slot?.name ?? "");
  const [color, setColor] = useState(slot ? { accent: slot.accent, bg: slot.accentBg } : PALETTE[core.slots.length % PALETTE.length]);
  const [major, setMajor] = useState(slot?.isMajor ?? false);
  const [spread, setSpread] = useState<Slot["spread"]>(slot?.spread ?? "none");
  const [goal, setGoal] = useState(slot?.weeklyGoalMin?.toString() ?? "");
  const [itemsText, setItemsText] = useState(slot ? slot.items.filter((it) => !it.done).map((it) => it.text).join("\n") : "子项 1\n子项 2\n子项 3");

  const save = () => {
    const n = name.trim();
    if (!n) {
      ui.toast("请填写方块名称");
      return false;
    }
    const lines = itemsText.split("\n").map((s) => s.trim()).filter(Boolean);
    const weeklyGoalMin = goal.trim() ? Math.max(1, Number(goal) || 0) : null;
    if (isNew) {
      core.addSlot({ name: n, accent: color.accent, accentBg: color.bg, items: lines, isMajor: major });
      core.updateSlot(core.slots[core.slots.length - 1].id, { weeklyGoalMin });
      ui.toast(`已新增「${n}」`);
    } else {
      // 保留旧子项的完成状态：同名行复用旧对象，新名字作为新子项
      const old = new Map(slot!.items.filter((it) => !it.done).map((it) => [it.text, it]));
      const next = lines.map((t) => old.get(t) ?? item(t));
      const matched = new Set(next);
      slot!.items = [...next, ...slot!.items.filter((it) => !matched.has(it))];
      core.updateSlot(slotId!, { name: n, accent: color.accent, accentBg: color.bg, isMajor: major, weeklyGoalMin, spread });
      slot!.index = Math.min(slot!.index, Math.max(0, next.length - 1));
      ui.toast(`已更新「${n}」`);
    }
    return undefined;
  };

  return (
    <Modal
      title={isNew ? "新增方块" : `编辑「${slot!.name}」`}
      desc="子项每行一条。任何子项都能左滑标记完成，完成的会归档不再显示。"
      saveText={isNew ? "创建" : "保存"}
      onSave={save}
      footer={
        slot ? (
          <button
            className="mini danger"
            onClick={() => {
              const r = core.deleteSlot(slot.id);
              ui.toast(r.ok ? `已删除「${r.name}」` : r.err);
              ui.closeModal();
            }}
          >
            删除此方块
          </button>
        ) : undefined
      }
    >
      <label className="field">
        方块名称
        <input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：核心研发" />
      </label>
      <div className="field">
        配色
        <div className="swatches">
          {PALETTE.map((p) => (
            <i key={p.accent} className={p.accent === color.accent ? "on" : ""} style={{ background: p.accent }} onClick={() => setColor(p)} />
          ))}
        </div>
      </div>
      <label className="chk">
        <input type="checkbox" checked={major} onChange={(e) => setMajor(e.target.checked)} />
        设为大号主线格（「大格混排」布局下占两行）
      </label>
      <div className="field">
        子项拆分展示
        <div className="seg">
          {([["none", "不拆分"], ["h", "横向平铺"], ["v", "竖向平铺"]] as [Slot["spread"], string][]).map(([m, label]) => (
            <button key={m} className={spread === m ? "on" : ""} onClick={() => setSpread(m)} title={m === "none" ? "单个滚轮方块" : m === "h" ? "每个子项拆成独立小方块，横排一组" : "每个子项拆成独立小方块，竖排一组"}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <label className="field">
        每周目标（分钟，留空为不设）
        <input className="input" type="number" min={1} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="例如 900" />
      </label>
      <label className="field">
        子项
        <textarea className="textarea" value={itemsText} onChange={(e) => setItemsText(e.target.value)} />
      </label>
    </Modal>
  );
}
