import React from "react";

interface State {
  err: Error | null;
}

/**
 * 渲染错误边界：组件崩溃时显示可复制的错误信息，而不是整块白屏/只剩背景网格。
 * 点击浮层清除错误并尝试重新渲染 children。
 */
export class ErrorBoundary extends React.Component<{ children: React.ReactNode; label: string }, State> {
  state: State = { err: null };

  static getDerivedStateFromError(err: Error): State {
    return { err };
  }

  componentDidCatch(err: Error) {
    console.error(`[${this.props.label}]`, err);
  }

  render() {
    if (this.state.err) {
      return (
        <div
          onClick={() => this.setState({ err: null })}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 99999,
            background: "rgba(42, 20, 20, 0.93)",
            color: "#ffd7d7",
            padding: 16,
            overflow: "auto",
            fontFamily: "Consolas, monospace",
            fontSize: 12,
            cursor: "pointer",
          }}
        >
          <b>【{this.props.label}】界面出错 —— 点击本区域可重试渲染；请把下面的报错发给开发者</b>
          <pre style={{ whiteSpace: "pre-wrap", marginTop: 8 }}>{String(this.state.err.stack || this.state.err)}</pre>
        </div>
      );
    }
    return this.props.children;
  }
}
