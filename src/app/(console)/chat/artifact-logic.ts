/**
 * 产物卡片 · 纯函数
 *
 * 与 export-logic.ts 同一条原则：展示层的地址/类型判断错了，用户就可能点开一个
 * 外站链接，或把 HTML 报告当成普通图片处理。安全判定独立出来，便于单测。
 */
import type { TaskArtifact } from "./chat-types";

/** 只接受站内相对路径（与 run-stream 的闸口保持一致） */
export function safeArtifactHref(url: string | undefined): string | null {
  const u = (url ?? "").trim();
  if (!u.startsWith("/") || u.startsWith("//")) return null;
  return u;
}

export function artifactSizeLabel(bytes: number): string {
  const n = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function artifactTitle(a: Pick<TaskArtifact, "title" | "filename">): string {
  const t = (a.title ?? "").trim();
  return t || a.filename || "产物";
}

export function artifactKindLabel(mime: string): string {
  const m = (mime ?? "").toLowerCase();
  if (m.startsWith("image/")) return "图片";
  if (m === "application/pdf") return "PDF";
  if (m === "text/html") return "HTML 报表";
  if (m === "text/csv") return "CSV";
  if (m.includes("spreadsheet") || m.includes("excel")) return "Excel";
  if (m.includes("presentation")) return "演示文稿";
  if (m.includes("wordprocessing")) return "Word";
  if (m === "application/json") return "JSON";
  if (m.startsWith("text/")) return "文本";
  return "文件";
}

export function artifactPreviewHref(a: Pick<TaskArtifact, "previewUrl">): string | null {
  return safeArtifactHref(a.previewUrl);
}

export function isImageArtifact(mime: string): boolean {
  return /^image\//i.test(mime ?? "");
}
