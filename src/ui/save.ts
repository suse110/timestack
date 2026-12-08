/**
 * 导出文本文件。
 * 桌面端（Tauri）交给 Rust 写进系统下载目录——WebView2 会静默吞掉 a[download] + blob，
 * 用户在窗口里看不到任何反应；浏览器里退回普通下载（手机外屏 / 开发时用）。
 * 返回写出的完整路径，浏览器里返回 null。
 */
export async function saveText(name: string, content: string, mime: string): Promise<string | null> {
  if ("__TAURI_INTERNALS__" in window) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<string>("export_text_file", { name, content });
  }
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  // 有的浏览器要求节点在文档里才触发下载
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return null;
}
