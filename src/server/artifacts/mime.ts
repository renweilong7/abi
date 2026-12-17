/**
 * 产物文件类型与文件名（纯函数）
 *
 * 这里的判定会被下载接口用来设置 Content-Type / Content-Disposition，也会被前端
 * 用来决定「能不能内联预览」。宁可保守：认不出的扩展统一存成
 * `application/octet-stream`，永远按下载处理。
 */

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  html: "text/html",
  htm: "text/html",
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  json: "application/json",
  md: "text/markdown",
  txt: "text/plain",
  zip: "application/zip",
};

export function extensionOf(filename: string): string {
  const name = (filename ?? "").trim().toLowerCase();
  const at = name.lastIndexOf(".");
  return at > 0 ? name.slice(at + 1) : "";
}

export function mimeForFilename(filename: string): string {
  return MIME_BY_EXT[extensionOf(filename)] ?? "application/octet-stream";
}

export function isImageMime(mime: string): boolean {
  return /^image\//i.test(mime);
}

export function isHtmlMime(mime: string): boolean {
  return mime === "text/html" || mime === "application/xhtml+xml";
}

export function isPdfMime(mime: string): boolean {
  return mime === "application/pdf";
}

/**
 * 是否允许在浏览器里直接打开（而不是只能下载）。
 *
 * 返回 true 的内容在路由层会带 `Content-Security-Policy: sandbox`；
 * 其余一律 attachment，避免浏览器把未知内容当页面执行。
 */
export function isPreviewableMime(mime: string): boolean {
  return (
    isImageMime(mime) ||
    isHtmlMime(mime) ||
    isPdfMime(mime) ||
    mime === "text/plain" ||
    mime === "text/markdown"
  );
}

/** 去掉路径分隔符与控制字符，避免模型给的路径变成下载头里的路径穿越 */
export function sanitizeArtifactFilename(raw: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 120)
    .trim();
  return cleaned || "artifact";
}

/** 从沙箱相对路径里取文件名（只作为默认 filename） */
export function basenameOfPath(path: string): string {
  const p = (path ?? "").replace(/\\/g, "/");
  const at = p.lastIndexOf("/");
  return at >= 0 ? p.slice(at + 1) : p;
}
