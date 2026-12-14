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
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Database, Loader2, PlugZap, Save, Sparkles, Trash2 } from "lucide-react";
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
  ping: { ok: boolean; message: string; latencyMs: number; hasSchema?: boolean };
  writerUrlMasked: string;
  runnerUrlMasked: string;
};

type TestResult = { ok: boolean; latencyMs?: number; user?: string; database?: string; hasSchema?: boolean; hint?: string; error?: string };

type ProvisionResponse = {
  ok: boolean;
  database: string;
  schema: string;
  created: { database: boolean; schema: boolean; roles: { writer: boolean; runner: boolean } };
  guard: { checked: boolean; violations: string[] };
};

const SOURCE_TEXT = {
  db: { text: "已配置（数据库）", cls: "text-emerald-700" },
  env: { text: "来自环境变量", cls: "text-amber-700" },
  none: { text: "未配置", cls: "text-slate-400" },
} as const;

const EMPTY_ADMIN = {
  host: "127.0.0.1",
  port: "5432",
  username: "postgres",
  password: "",
  database: "mcp_workspace",
  sslmode: "prefer" as "disable" | "prefer" | "require",
};

export function WorkspaceSettingsPanel({ canEdit }: { canEdit: boolean }) {
  const toast = useToast();
  const [data, setData] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);

  const [writerUrl, setWriterUrl] = useState("");
  const [runnerUrl, setRunnerUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<"writer" | "runner" | null>(null);
  const [testResult, setTestResult] = useState<{ which: "writer" | "runner"; r: TestResult } | null>(null);
  const [admin, setAdmin] = useState(EMPTY_ADMIN);
  const [provisioning, setProvisioning] = useState(false);
  const [provisionResult, setProvisionResult] = useState<ProvisionResponse | null>(null);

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

  /**
   * 一键初始化：管理账号密码只随本次请求发送，后端用完即丢，不落库。
   * 已存在的 ABI 角色密码会被重置（否则拿不到可用的连接串），所以先确认一次。
   */
  const provision = async () => {
    if (!admin.host.trim() || !admin.username.trim() || !admin.password) {
      toast.push({ kind: "info", title: "请填写完整的 PostgreSQL 管理连接信息", description: "主机、用户名、密码都不能为空" });
      return;
    }
    const database = admin.database.trim() || "mcp_workspace";
    const ok = confirm(
      `将用 ${admin.username}@${admin.host}:${admin.port} 初始化结果库「${database}」。\n\n` +
        "会创建（或复用）：库、workspace_writer / workspace_runner 两个低权限账号、run_cache schema。\n" +
        "已存在的 ABI 专用角色密码会被重置。\n\n" +
        "管理账号密码只用于本次请求，不会保存。继续？",
    );
    if (!ok) return;

    setProvisioning(true);
    setProvisionResult(null);
    try {
      const r = await api<ProvisionResponse>("/api/admin/workspace/provision", {
        method: "POST",
        body: JSON.stringify({ ...admin, database, port: Number(admin.port) }),
      });
      setProvisionResult(r);
      setAdmin((a) => ({ ...a, password: "" }));
      setTestResult(null);
      await load();
      toast.push({ kind: "success", title: "初始化完成", description: "连接串已加密保存，下一条查询生效，无需重启" });
    } catch (e) {
      toast.push({ kind: "error", title: "初始化失败", description: (e as Error).message });
    } finally {
      setProvisioning(false);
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
  /** 连接通了但 schema 没建：之前这种情况也显示「已就绪」，配完才发现落不了盘 */
  const needsSchema = Boolean(data?.enabled && data.ping.hasSchema === false);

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
          needsSchema
            ? "border-amber-200 bg-amber-50/60"
            : data?.enabled
              ? "border-emerald-200 bg-emerald-50/60"
              : "border-amber-200 bg-amber-50/60",
        )}
      >
        {needsSchema ? (
          <p className="flex items-start gap-1.5 text-amber-800">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              连接成功，但缺少 <code className="rounded bg-white/70 px-1">run_cache</code> schema —— 结果仍然落不了盘。
              <br />
              用下面的「一键初始化」，或执行 <code className="rounded bg-white/70 px-1">npm run db:workspace</code>。
            </span>
          </p>
        ) : data?.enabled ? (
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

      {/* 一键初始化：只填管理账号，库 / 角色 / schema 由系统建 */}
      <div className="rounded-lg border border-slate-200 bg-white p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 text-[12.5px] font-semibold text-slate-700">
            <Sparkles className="h-3.5 w-3.5 text-amber-500" />
            一键初始化（推荐）
          </h3>
          <span className="text-[11px] text-slate-400">管理密码只用于本次请求，不会保存</span>
        </div>
        <p className="mt-1 text-[11.5px] leading-relaxed text-slate-500">
          填一个有建库 / 建角色权限的 PostgreSQL 账号（超级用户，或同时具备 <code className="rounded bg-slate-100 px-1">CREATEDB</code> +{" "}
          <code className="rounded bg-slate-100 px-1">CREATEROLE</code>）。系统会自动创建库、两个低权限账号和{" "}
          <code className="rounded bg-slate-100 px-1">run_cache</code>，并直接启用。
        </p>

        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          <AdminField label="主机">
            <input
              className="input h-8 w-full font-mono text-[11.5px]"
              value={admin.host}
              onChange={(e) => setAdmin((a) => ({ ...a, host: e.target.value }))}
              placeholder="127.0.0.1"
              disabled={!canEdit || provisioning}
              spellCheck={false}
            />
          </AdminField>
          <AdminField label="端口">
            <input
              className="input h-8 w-full font-mono text-[11.5px]"
              value={admin.port}
              onChange={(e) => setAdmin((a) => ({ ...a, port: e.target.value.replace(/[^0-9]/g, "") }))}
              placeholder="5432"
              inputMode="numeric"
              disabled={!canEdit || provisioning}
            />
          </AdminField>
          <AdminField label="用户名">
            <input
              className="input h-8 w-full font-mono text-[11.5px]"
              value={admin.username}
              onChange={(e) => setAdmin((a) => ({ ...a, username: e.target.value }))}
              placeholder="postgres"
              autoComplete="off"
              spellCheck={false}
              disabled={!canEdit || provisioning}
            />
          </AdminField>
          <AdminField label="密码">
            <input
              type="password"
              className="input h-8 w-full font-mono text-[11.5px]"
              value={admin.password}
              onChange={(e) => setAdmin((a) => ({ ...a, password: e.target.value }))}
              placeholder="只用于本次初始化"
              autoComplete="off"
              spellCheck={false}
              disabled={!canEdit || provisioning}
            />
          </AdminField>
          <AdminField label="结果库名">
            <input
              className="input h-8 w-full font-mono text-[11.5px]"
              value={admin.database}
              onChange={(e) => setAdmin((a) => ({ ...a, database: e.target.value }))}
              placeholder="mcp_workspace"
              spellCheck={false}
              disabled={!canEdit || provisioning}
            />
          </AdminField>
          <AdminField label="SSL">
            <select
              className="input h-8 w-full text-[11.5px]"
              value={admin.sslmode}
              onChange={(e) => setAdmin((a) => ({ ...a, sslmode: e.target.value as typeof a.sslmode }))}
              disabled={!canEdit || provisioning}
            >
              <option value="prefer">prefer（默认，能连就用）</option>
              <option value="disable">disable（内网 / 本地）</option>
              <option value="require">require（强制 SSL）</option>
            </select>
          </AdminField>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn-primary btn-sm"
            onClick={() => void provision()}
            disabled={!canEdit || provisioning}
          >
            {provisioning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
            初始化并启用
          </button>
          {!canEdit && <span className="text-[11.5px] text-slate-400">需要「系统设置」写权限</span>}
          {provisionResult && (
            <span className="text-[11px] text-emerald-700">
              已完成：{provisionResult.database} / {provisionResult.schema}
              {provisionResult.guard.violations.length > 0 && (
                <span className="ml-1 text-amber-700">· runner 权限校验有告警</span>
              )}
            </span>
          )}
        </div>
        {provisionResult && provisionResult.guard.violations.length > 0 && (
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-amber-700">
            {provisionResult.guard.violations.map((v) => (
              <li key={v}>{v}</li>
            ))}
          </ul>
        )}
      </div>

      {/* 手动配置：已有库 / 托管 PG 不允许建库时用 */}
      <div className="border-t border-slate-100 pt-2">
        <h3 className="text-[12.5px] font-semibold text-slate-700">手动填写连接串</h3>
        <p className="mt-0.5 text-[11.5px] text-slate-400">
          适合数据库已由 DBA 建好，或托管 PG 不允许建库 / 建角色的场景。连接串里有密码，保存后只显示脱敏形态。
        </p>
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
        「一键初始化」需要 PostgreSQL 管理账号；没有建库权限时，可以让 DBA 建好后在下面填连接串，
        或在服务器上执行 <code className="rounded bg-slate-100 px-1">npm run db:workspace</code>。
        平台自身的配置库与结果库分开，互不影响。
      </p>
    </section>
  );
}

function AdminField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-0.5 block text-[11px] text-slate-500">{label}</span>
      {children}
    </label>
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
