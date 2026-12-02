"use client";

/**
 * 结果工作区设置
 *
 * 解决一个很现实的问题：多步分析依赖 PG 连接，但原先只能改 `.env` 再重启。
 * 不会改配置文件的人，就没法用这个平台最核心的功能。
 *
 * ## 密码怎么处理（最容易写错的地方）
 *
 * 连接串里有密码，所以：
 *   - **绝不回显明文**：输入框默认是空的，placeholder 显示「已配置：postgres://user:******@host/db」
 *   - **留空 = 不修改**：管理员只改数据库名时，不该把已存的密码清掉
 *   - **要清空必须显式点**「清除」，不靠「留空」表达，避免误删
 *
 * ## 保存前先试连
 *
 * 填完先点「测试连接」：能立刻知道是「连不上」「没有 run_cache schema」还是「账号没权限」。
 * 保存后才发现连不上，管理员只能反复改、反复猜。
 */
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Database, Loader2, PlugZap, Save, Trash2 } from "lucide-react";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";

type Payload = {
  view: {
    configuredInDb: boolean;
    fromEnv: boolean;
    writerAccount: string;
    runnerAccount: string;
    database: string;
    schema: string;
    source: "db" | "env" | "none";
  };
  enabled: boolean;
  reason: string;
  ping: { ok: boolean; message: string; latencyMs: number };
  writerUrlMasked: string;
  runnerUrlMasked: string;
};

type TestResult = { ok: boolean; latencyMs?: number; user?: string; database?: string; hasSchema?: boolean; hint?: string; error?: string };

const SOURCE_TEXT = {
  db: { text: "已配置（数据库）", cls: "text-emerald-700" },
  env: { text: "来自环境变量", cls: "text-amber-700" },
  none: { text: "未配置", cls: "text-slate-400" },
} as const;

export function WorkspaceSettingsPanel({ canEdit }: { canEdit: boolean }) {
  const toast = useToast();
  const [data, setData] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);

  const [writerUrl, setWriterUrl] = useState("");
  const [runnerUrl, setRunnerUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<"writer" | "runner" | null>(null);
  const [testResult, setTestResult] = useState<{ which: "writer" | "runner"; r: TestResult } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api<Payload>("/api/admin/workspace"));
    } catch (e) {
      toast.push({ kind: "error", title: "读取失败", description: (e as Error).message });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const runTest = async (which: "writer" | "runner") => {
    const url = which === "writer" ? writerUrl : runnerUrl;
    if (!url.trim()) {
      toast.push({ kind: "info", title: "请先填写连接串", description: "留空表示沿用已保存的值" });
      return;
    }
    setTesting(which);
    setTestResult(null);
    try {
      const r = await api<TestResult>("/api/admin/workspace", {
        method: "POST",
        body: JSON.stringify({ url: url.trim() }),
      });
      setTestResult({ which, r });
    } catch (e) {
      setTestResult({ which, r: { ok: false, error: (e as Error).message } });
    } finally {
      setTesting(null);
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      // 空串 = 不修改（后端 undefined 才是「不动」，这里只在用户填了才传）
      const patch: Record<string, string> = {};
      if (writerUrl.trim()) patch.writerUrl = writerUrl.trim();
      if (runnerUrl.trim()) patch.runnerUrl = runnerUrl.trim();
      if (Object.keys(patch).length === 0) {
        toast.push({ kind: "info", title: "没有改动", description: "填写要更新的连接串后再保存" });
        return;
      }
      await api("/api/admin/workspace", { method: "PUT", body: JSON.stringify(patch) });
      setWriterUrl("");
      setRunnerUrl("");
      setTestResult(null);
      await load();
      toast.push({ kind: "success", title: "已保存", description: "下一条查询即生效，无需重启服务" });
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const clearField = async (which: "writerUrl" | "runnerUrl") => {
    if (!confirm(which === "writerUrl" ? "清除写入账号连接串？清除后结果不再落盘。" : "清除只读账号连接串？清除后多步分析与翻页不可用。")) return;
    setSaving(true);
    try {
      await api("/api/admin/workspace", { method: "PUT", body: JSON.stringify({ [which]: "" }) });
      await load();
      toast.push({ kind: "success", title: "已清除" });
    } catch (e) {
      toast.push({ kind: "error", title: "清除失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <section className="section">
        <div className="flex items-center gap-2 text-[12.5px] text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin" />
          读取中…
        </div>
      </section>
    );
  }

  const src = SOURCE_TEXT[data?.view.source ?? "none"];

  return (
    <section className="section space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-1.5 text-[13.5px] font-semibold text-slate-800">
            <Database className="h-4 w-4 text-slate-400" />
            结果工作区
          </h2>
          <p className="mt-0.5 text-[12px] text-slate-500">
            查询结果会落成 PostgreSQL 表并保留 24 小时。启用后可以翻页、用 <code className="rounded bg-slate-100 px-1">abi://</code> 做多步分析。
          </p>
        </div>
        <span className={cn("text-[11.5px] font-medium", src.cls)}>{src.text}</span>
      </div>

      {/* 当前状态 */}
      <div
        className={cn(
          "rounded-lg border px-3 py-2.5 text-[12px]",
          data?.enabled ? "border-emerald-200 bg-emerald-50/60" : "border-amber-200 bg-amber-50/60",
        )}
      >
        {data?.enabled ? (
          <p className="flex items-start gap-1.5 text-emerald-800">
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              已就绪 · 延迟 {data.ping.latencyMs}ms · 数据库 <b className="font-mono">{data.view.database || "—"}</b>
            </span>
          </p>
        ) : (
          <p className="flex items-start gap-1.5 text-amber-800">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              未启用：{data?.reason || "未配置连接串"}。
              <br />
              当前查询仍正常返回，但结果不会落盘，因此不能翻页、也不能用 <code className="rounded bg-white/70 px-1">abi://</code> 引用。
            </span>
          </p>
        )}
      </div>

      {/* 两个账号 */}
      <div className="grid gap-3">
        <UrlField
          label="写入账号（workspace_writer）"
          hint="服务端建表、写入、清理用。模型 SQL 不会用它执行。"
          configured={Boolean(data?.view.writerAccount)}
          masked={data?.writerUrlMasked ?? ""}
          value={writerUrl}
          onChange={setWriterUrl}
          onTest={() => void runTest("writer")}
          testing={testing === "writer"}
          disabled={!canEdit || saving}
          onClear={() => void clearField("writerUrl")}
          result={testResult?.which === "writer" ? testResult.r : null}
        />
        <UrlField
          label="只读账号（workspace_runner）"
          hint="执行模型 SQL 与翻页用，只能 SELECT，且每张表都有行级安全策略。"
          configured={Boolean(data?.view.runnerAccount)}
          masked={data?.runnerUrlMasked ?? ""}
          value={runnerUrl}
          onChange={setRunnerUrl}
          onTest={() => void runTest("runner")}
          testing={testing === "runner"}
          disabled={!canEdit || saving}
          onClear={() => void clearField("runnerUrl")}
          result={testResult?.which === "runner" ? testResult.r : null}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn-primary btn-sm" onClick={() => void save()} disabled={!canEdit || saving}>
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
          保存
        </button>
        {data?.view.source === "env" && (
          <span className="text-[11.5px] text-slate-500">当前生效的是环境变量配置；在这里保存会优先使用数据库里的值。</span>
        )}
        {!canEdit && <span className="text-[11.5px] text-slate-400">需要「系统设置」写权限</span>}
      </div>

      <p className="text-[11.5px] leading-relaxed text-slate-400">
        还没有数据库？在服务器上执行 <code className="rounded bg-slate-100 px-1">npm run db:workspace</code> 会自动建库、
        建这两个低权限账号并打印连接串。平台自身的配置库与结果库分开，互不影响。
      </p>
    </section>
  );
}

function UrlField({
  label,
  hint,
  configured,
  masked,
  value,
  onChange,
  onTest,
  testing,
  disabled,
  onClear,
  result,
}: {
  label: string;
  hint: string;
  configured: boolean;
  masked: string;
  value: string;
  onChange: (v: string) => void;
  onTest: () => void;
  testing: boolean;
  disabled: boolean;
  onClear: () => void;
  result: TestResult | null;
}) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label className="text-[12.5px] font-medium text-slate-700">{label}</label>
        {configured && (
          <button
            type="button"
            onClick={onClear}
            disabled={disabled}
            className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-rose-600 disabled:opacity-50"
          >
            <Trash2 className="h-3 w-3" />
            清除
          </button>
        )}
      </div>
      <p className="mb-1.5 text-[11px] text-slate-400">{hint}</p>
      <div className="flex gap-1.5">
        <input
          type="password"
          className="input h-8 flex-1 font-mono text-[11.5px]"
          placeholder={configured ? `已配置：${masked}` : "postgres://user:pass@127.0.0.1:5432/mcp_workspace"}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="button" className="btn-secondary h-8 shrink-0 px-2 text-[11.5px]" onClick={onTest} disabled={disabled || testing}>
          {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlugZap className="h-3.5 w-3.5" />}
          测试
        </button>
      </div>
      {result && (
        <p className={cn("mt-1.5 text-[11px]", result.ok ? "text-emerald-700" : "text-rose-600")}>
          {result.ok
            ? `连接成功（${result.latencyMs}ms）· 账号 ${result.user} · 库 ${result.database}${result.hasSchema ? "" : " · 缺少 run_cache schema"}`
            : `失败：${result.error ?? "未知错误"}`}
        </p>
      )}
      {result?.ok && result.hint && !result.hasSchema && (
        <p className="mt-1 text-[11px] text-amber-700">{result.hint}</p>
      )}
    </div>
  );
}
