import { useEffect, useRef, useState, type DragEvent } from "react";
import { isTauri } from "../account";
import type { Attachment } from "../core/types";
import { useUi } from "./hooks";

const MAX_FILE = 20 * 1024 * 1024;
const FULL_EDGE = 1600;
const THUMB_EDGE = 320;

function uid() {
  return `att_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result ?? ""));
    r.onerror = () => reject(r.error ?? new Error("读取图片失败"));
    r.readAsDataURL(blob);
  });
}

async function drawBlob(source: CanvasImageSource, width: number, height: number, maxEdge: number): Promise<Blob> {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法处理图片");
  ctx.drawImage(source, 0, 0, w, h);
  const webp = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.86));
  if (webp && webp.size > 0) return webp;
  const jpg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.86));
  if (jpg) return jpg;
  throw new Error("图片压缩失败");
}

async function compress(file: File): Promise<{ full: Blob; thumb: Blob; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  try {
    const full = await drawBlob(bitmap, bitmap.width, bitmap.height, FULL_EDGE);
    const thumb = await drawBlob(bitmap, bitmap.width, bitmap.height, THUMB_EDGE);
    return { full, thumb, width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

async function saveAttachment(file: File, accountId: string): Promise<Attachment> {
  if (!file.type.startsWith("image/")) throw new Error("只支持图片");
  if (file.size > MAX_FILE) throw new Error(`单张图片不能超过 ${MAX_FILE / 1024 / 1024}MB`);
  const { full, thumb, width, height } = await compress(file);
  const ext = full.type.includes("png") ? "png" : full.type.includes("webp") ? "webp" : "jpg";
  const id = uid();
  if (accountId !== "demo" && isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    const result = await invoke<{ file: string; thumb: string | null; size: number }>("attachment_save", {
      accountId,
      ext,
      bytes: Array.from(new Uint8Array(await full.arrayBuffer())),
      thumb: Array.from(new Uint8Array(await thumb.arrayBuffer())),
    });
    return {
      id,
      name: file.name || `图片.${ext}`,
      mime: full.type,
      size: result.size,
      width,
      height,
      file: result.file,
      thumb: result.thumb ?? undefined,
    };
  }
  const [dataUrl, thumbDataUrl] = await Promise.all([blobToDataUrl(full), blobToDataUrl(thumb)]);
  return {
    id,
    name: file.name || `图片.${ext}`,
    mime: full.type,
    size: full.size,
    width,
    height,
    dataUrl,
    thumbDataUrl,
  };
}

function useAttachmentUrl(att: Attachment, thumb: boolean, accountId: string) {
  const [src, setSrc] = useState(
    thumb ? att.thumbDataUrl ?? att.dataUrl ?? "" : att.dataUrl ?? "",
  );
  useEffect(() => {
    if (!att.file || accountId === "demo" || !isTauri()) return;
    let dead = false;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) =>
        invoke<string>("attachment_read", {
          accountId,
          file: thumb ? att.thumb ?? att.file : att.file,
        }),
      )
      .then((b64) => {
        if (!dead) setSrc(`data:${att.mime || "image/webp"};base64,${b64}`);
      })
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [att.id, att.file, att.thumb, att.mime, thumb, accountId, att.dataUrl, att.thumbDataUrl]);
  return src;
}

function Lightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="attach-lightbox" onMouseDown={onClose}>
      <img src={src} alt={alt} onMouseDown={(e) => e.stopPropagation()} />
    </div>
  );
}

function Thumb({
  att,
  accountId,
  onOpen,
  onRemove,
}: {
  att: Attachment;
  accountId: string;
  onOpen: () => void;
  onRemove?: () => void;
}) {
  const src = useAttachmentUrl(att, true, accountId);
  return (
    <button className="attach-thumb" onClick={onOpen} title={`${att.name}（${Math.round(att.size / 1024)}KB）`}>
      {src ? <img src={src} alt={att.name} loading="lazy" /> : <span className="attach-ph">图片</span>}
      {onRemove && (
        <span
          className="attach-del"
          title="删除图片"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          ×
        </span>
      )}
    </button>
  );
}

async function fullAttachmentUrl(att: Attachment, accountId: string): Promise<string> {
  if (att.dataUrl) return att.dataUrl;
  if (att.file && accountId !== "demo" && isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    const b64 = await invoke<string>("attachment_read", { accountId, file: att.file });
    return `data:${att.mime || "image/webp"};base64,${b64}`;
  }
  return att.thumbDataUrl ?? "";
}

/** 编辑备注时添加 / 删除图片。图片先压缩，再存本地文件（演示/浏览器用 data URL）。 */
export function AttachmentEditor({
  accountId,
  value,
  onChange,
}: {
  accountId: string;
  value: Attachment[];
  onChange: (next: Attachment[]) => void;
}) {
  const ui = useUi();
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);

  const openFull = (att: Attachment) => {
    void fullAttachmentUrl(att, accountId)
      .then((src) => src && setPreview(src))
      .catch((e) => ui.toast(e instanceof Error ? e.message : String(e)));
  };

  const ingest = async (files: File[]) => {
    const imgs = files.filter((f) => f.type.startsWith("image/"));
    if (!imgs.length) return;
    setBusy(true);
    try {
      const next = [...value];
      for (const f of imgs) {
        try {
          next.push(await saveAttachment(f, accountId));
        } catch (e) {
          ui.toast(e instanceof Error ? e.message : String(e));
        }
      }
      onChange(next);
    } finally {
      setBusy(false);
    }
  };

  const ingestRef = useRef(ingest);
  ingestRef.current = ingest;

  // 备注 textarea 和附件区是兄弟节点，粘贴事件不会冒泡到附件区；
  // 编辑器打开期间监听 document，保证截图粘贴在输入框里也能被接住。
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const dt = e.clipboardData;
      if (!dt) return;
      const items = Array.from(dt.items)
        .map((i) => i.getAsFile())
        .filter((f): f is File => !!f);
      const files = [...items, ...Array.from(dt.files)];
      const unique = Array.from(
        new Map(files.map((f) => [`${f.name}|${f.size}|${f.type}`, f] as const)).values(),
      ).filter((f) => f.type.startsWith("image/"));
      if (!unique.length) return;
      e.preventDefault();
      void ingestRef.current(unique);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, []);

  const remove = (att: Attachment) => {
    onChange(value.filter((x) => x.id !== att.id));
    if (att.file && accountId !== "demo" && isTauri()) {
      void import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("attachment_delete", { accountId, file: att.file, thumb: att.thumb ?? null }))
        .catch(() => {});
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    void ingest(Array.from(e.dataTransfer.files));
  };

  return (
    <div className="attach-editor" onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
      {value.length > 0 && (
        <div className="attach-grid">
          {value.map((att) => (
            <Thumb
              key={att.id}
              att={att}
              accountId={accountId}
              onOpen={() => openFull(att)}
              onRemove={() => remove(att)}
            />
          ))}
        </div>
      )}
      <div className="attach-actions">
        <button className="mini" type="button" disabled={busy} onClick={() => inputRef.current?.click()}>
          {busy ? "处理中…" : "＋ 添加图片"}
        </button>
        <span className="muted">支持 Ctrl+V 粘贴截图、拖入图片；不限制张数</span>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          void ingest(files);
        }}
      />
      {preview && <Lightbox src={preview} alt="图片预览" onClose={() => setPreview(null)} />}
    </div>
  );
}

// 编辑器里点缩略图由 openFull 读取原图；这里只保留缩略图展示。

/** 只读展示：备注列表、任务备注里的图片。 */
export function AttachmentGallery({ attachments, accountId }: { attachments?: Attachment[]; accountId: string }) {
  const ui = useUi();
  const [preview, setPreview] = useState<string | null>(null);
  if (!attachments?.length) return null;
  const openFull = (att: Attachment) => {
    void fullAttachmentUrl(att, accountId)
      .then((src) => src && setPreview(src))
      .catch((e) => ui.toast(e instanceof Error ? e.message : String(e)));
  };
  return (
    <div className="attach-gallery">
      {attachments.map((att) => (
        <Thumb key={att.id} att={att} accountId={accountId} onOpen={() => openFull(att)} />
      ))}
      {preview && <Lightbox src={preview} alt="图片预览" onClose={() => setPreview(null)} />}
    </div>
  );
}

/** 任务行 / 备注行用：只显示图片数量，不加载图片。 */
export function attachmentCount(task: { note?: string; attachments?: Attachment[] }): number {
  return (task.note?.trim() ? 1 : 0) + (task.attachments?.length ?? 0);
}
