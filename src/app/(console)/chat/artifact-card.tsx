"use client";

/**
 * 产物交付卡 —— 沙箱生成的图表 / 报表 / 文件
 *
 * 与 ExportCard 的区别：ExportCard 交付的是「源库 SQL 的 CSV 全量导出」，
 * 这里交付的是 Agent 在沙箱里新生成的文件（PNG/HTML/PDF/XLSX…），
 * 既可以在浏览器里预览，也可以下载。
 */
import { useCallback, useState } from "react";
import {
  AlertTriangle,
  Check,
  Download,
  ExternalLink,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileCode2,
  File,
} from "lucide-react";
import { cn } from "@/components/ui/cn";
import type { TaskArtifact } from "./chat-types";
import {
  artifactKindLabel,
  artifactPreviewHref,
  artifactSizeLabel,
  artifactTitle,
  isImageArtifact,
  safeArtifactHref,
} from "./artifact-logic";

function ArtifactGlyph({ mime }: { mime: string }) {
  if (isImageArtifact(mime)) return <FileImage className="h-4 w-4" />;
  if (mime === "text/html" || mime === "application/pdf") return <FileCode2 className="h-4 w-4" />;
  if (mime === "text/csv" || mime.includes("spreadsheet") || mime.includes("excel")) {
    return <FileSpreadsheet className="h-4 w-4" />;
  }
  if (mime.startsWith("text/")) return <FileText className="h-4 w-4" />;
  return <File className="h-4 w-4" />;
}

export function ArtifactCard({ artifacts }: { artifacts: TaskArtifact[] }) {
  const items = (Array.isArray(artifacts) ? artifacts : []).filter(
    (a): a is TaskArtifact => Boolean(a) && typeof a === "object" && safeArtifactHref(a.downloadUrl) !== null,
  );
  if (items.length === 0) return null;

  return (
    <section aria-label="生成的产物" className="overflow-hidden rounded-xl border border-brand-200 bg-brand-50/40">
      <header className="flex items-center gap-1.5 border-b border-brand-200/70 px-3.5 py-2">
        <FileImage className="h-3.5 w-3.5 shrink-0 text-brand-700" />
        <h3 className="text-[12px] font-semibold text-brand-900">
          {items.length > 1 ? `${items.length} 个文件已生成` : "文件已生成"}
        </h3>
        <span className="ml-auto text-[10.5px] text-brand-700/70">可预览 / 下载</span>
      </header>
      <ul className="divide-y divide-brand-200/50">
        {items.map((a) => (
          <ArtifactRow key={`${a.artifactId}|${a.path}`} a={a} />
        ))}
      </ul>
    </section>
  );
}

function ArtifactRow({ a }: { a: TaskArtifact }) {
  const download = safeArtifactHref(a.downloadUrl);
  const preview = artifactPreviewHref(a);
  const [started, setStarted] = useState(false);
  const onDownload = useCallback(() => setStarted(true), []);
  const warnings = Array.isArray(a.warnings) ? a.warnings.filter((w) => typeof w === "string" && w.trim()) : [];
  const title = artifactTitle(a);

  return (
    <li className="flex items-start gap-3 px-3.5 py-3">
      {preview && isImageArtifact(a.mime) && (
        <a
          href={preview}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-0.5 block h-16 w-24 shrink-0 overflow-hidden rounded-lg bg-white ring-1 ring-brand-200"
          title="打开图片预览"
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- 站内鉴权图片，不走 next/image 优化 */}
          <img src={preview} alt={title} className="h-full w-full object-cover" />
        </a>
      )}
      {!preview || !isImageArtifact(a.mime) ? (
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-brand-700 ring-1 ring-brand-200">
          <ArtifactGlyph mime={a.mime} />
        </span>
      ) : null}

      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="min-w-0 truncate text-[12.5px] font-medium text-slate-800" title={a.filename}>
            {title}
          </span>
          <span className="rounded bg-white px-1 py-px text-[10px] font-medium text-slate-500 ring-1 ring-slate-200">
            {artifactKindLabel(a.mime)}
          </span>
          <span className="text-[10.5px] text-slate-400">{artifactSizeLabel(a.size)}</span>
        </div>
        {a.filename && a.filename !== title && (
          <p className="truncate text-[11px] text-slate-500" title={a.filename}>
            {a.filename}
          </p>
        )}
        {a.description && <p className="text-[11.5px] leading-relaxed text-slate-600">{a.description}</p>}
        {warnings.length > 0 && (
          <ul className="space-y-0.5 pt-0.5">
            {warnings.map((w) => (
              <li key={w} className="flex gap-1 text-[11px] leading-relaxed text-slate-500">
                <AlertTriangle className="mt-0.5 h-2.5 w-2.5 shrink-0 text-amber-500" />
                <span>{w}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {preview && (
          <a
            href={preview}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-lg border border-brand-200 bg-white px-2.5 py-1.5 text-[12px] font-medium text-brand-800 transition-colors hover:bg-brand-50"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            预览
          </a>
        )}
        <a
          href={download ?? "#"}
          download={a.filename}
          rel="noopener"
          onClick={onDownload}
          className={cn(
            "inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1",
            started ? "bg-white text-emerald-700 ring-1 ring-emerald-200" : "bg-brand-700 text-white hover:bg-brand-800",
          )}
        >
          {started ? <Check className="h-3.5 w-3.5" /> : <Download className="h-3.5 w-3.5" />}
          {started ? "下载已开始" : "下载"}
        </a>
      </div>
    </li>
  );
}
