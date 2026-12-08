import { useEffect } from "react";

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
      ["迷你条双击", "打开主窗口"],
      ["迷你条右键", "按方块选择子项 / 恢复挂起 / 完成当前"],
    ],
  },
];

/** 顶部 `?` 打开的快捷键帮助面板，复用普通弹窗样式。 */
export function HelpPanel({ onClose, onStartDemo }: { onClose: () => void; onStartDemo?: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal help-modal">
        <div className="modal-head">
          <span>快捷键与手势</span>
          <button className="mini" onClick={onClose} aria-label="关闭帮助">
            ×
          </button>
        </div>
        <div className="modal-body help-body">
          {GROUPS.map((group) => (
            <section key={group.title} className="help-group">
              <h3>{group.title}</h3>
              {group.rows.map(([key, desc]) => (
                <div key={key} className="help-row">
                  <span className="kbd">{key}</span>
                  <span>{desc}</span>
                </div>
              ))}
            </section>
          ))}
        </div>
        <div className="modal-foot">
          <div className="row">
            {onStartDemo && (
              <button className="mini" onClick={onStartDemo}>
                先看看演示
              </button>
            )}
            <span className="muted">按 Esc 或点击背景关闭</span>
          </div>
          <button className="primary" onClick={onClose}>
            知道了
          </button>
        </div>
      </div>
    </div>
  );
}
