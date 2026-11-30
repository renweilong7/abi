"use client";

/**
 * 访问令牌（PAT）管理
 *
 * 用户自助生成/吊销自己的令牌，用于让外部 Agent（Claude Code / Codex / Cursor…）
 * 通过 MCP 访问 ABI。
 *
 * 关键交互：
 *   - 生成后**明文只显示这一次**，用醒目的一次性面板展示，并提供「复制」与现成的配置片段
 *   - 列表只显示末 4 位、最近使用、过期时间、状态
 *   - 吊销后记录保留（保留审计线索），状态变为「已吊销」
 */
import { useCallback, useEffect, useState } from "react";
import {
  KeyRound,
  Plus,
  Trash2,
  Copy,
  Check,
  AlertTriangle,
  Clock,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import { api, useToast } from "@/components/ui/toast";
import { formatRelative, formatDateTime } from "@/lib/utils";

type TokenRow = {
  id: string;
  name: string;
  last4: string;
  note: string;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
};

type CreatedPayload = { token: TokenRow; plain: string };

const TTL_OPTIONS = [
  { value: 30, label: "30 天" },
  { value: 90, label: "90 天（推荐）" },
  { value: 365, label: "1 年" },
  { value: 0, label: "永久（不推荐）" },
];

export function TokensClient({ mcpUrl }: { mcpUrl: string }) {
  const toast = useToast();
  const [rows, setRows] = useState<TokenRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedPayload | null>(null);

  const load = useCallback(() => {
    api<{ tokens: TokenRow[] }>("/api/tokens")
      .then((r) => setRows(r.tokens))
      .catch((e) => toast.push({ kind: "error", title: "加载令牌失败", description: (e as Error).message }))
      .finally(() => setLoading(false));
  }, [toast]);

  useEffect(() => {
    load();
  }, [load]);

  const revoke = async (row: TokenRow) => {
    if (!confirm(`吊销令牌「${row.name}」？用它的 Agent 会立即失去访问权限。`)) return;
    try {
      await api(`/api/tokens?id=${row.id}`, { method: "DELETE" });
      toast.push({ kind: "success", title: "令牌已吊销" });
      load();
    } catch (e) {
      toast.push({ kind: "error", title: "吊销失败", description: (e as Error).message });
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="text-[18px] font-semibold">访问令牌</h1>
          <p className="mt-0.5 text-[12.5px] text-slate-500">
            生成令牌后，可把它配置到 Claude Code / Codex / Cursor 等支持 MCP 的 Agent，通过{" "}
            <code className="rounded bg-slate-100 px-1 font-mono text-[11.5px]">/api/mcp</code> 访问你被授权的数据。
          </p>
        </div>
        <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
          <Plus className="h-4 w-4" />
          生成令牌
        </button>
      </div>

      {/* 一次性明文展示 */}
      {created && <CreatedTokenPanel payload={created} mcpUrl={mcpUrl} onClose={() => setCreated(null)} />}

      {loading ? (
        <div className="card p-8 text-center text-[12.5px] text-slate-400">加载中…</div>
      ) : rows.length === 0 ? (
        <div className="card flex flex-col items-center px-6 py-12 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100 text-slate-400">
            <KeyRound className="h-5 w-5" />
          </div>
          <p className="mt-3 text-[13.5px] font-medium text-slate-800">还没有访问令牌</p>
          <p className="mt-1 max-w-md text-[12.5px] text-slate-500">
            令牌的权限与你本人完全一致：你能看到哪些表，它就能查哪些表；行级过滤与列级脱敏同样生效。
          </p>
          <button type="button" className="btn-primary mt-4" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" />
            生成第一个令牌
          </button>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>名称</th>
                <th>令牌</th>
                <th>状态</th>
                <th>最近使用</th>
                <th>过期</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const status = statusOf(r);
                return (
                  <tr key={r.id}>
                    <td>
                      <p className="font-medium text-slate-800">{r.name}</p>
                      {r.note && <p className="text-[11.5px] text-slate-500">{r.note}</p>}
                    </td>
                    <td className="num text-slate-500">abi_pat_••••{r.last4}</td>
                    <td>
                      <span className={status.badge}>{status.label}</span>
                    </td>
                    <td className="text-slate-500" title={r.lastUsedAt ? formatDateTime(r.lastUsedAt) : undefined}>
                      {r.revokedAt ? "—" : r.lastUsedAt ? formatRelative(r.lastUsedAt) : "从未使用"}
                    </td>
                    <td className="text-slate-500">
                      {r.revokedAt ? `已于 ${formatDateTime(r.revokedAt)} 吊销` : r.expiresAt ? formatDateTime(r.expiresAt) : "永不过期"}
                    </td>
                    <td className="text-right">
                      {status.label !== "已吊销" && (
                        <button type="button" className="btn-danger btn-sm" onClick={() => revoke(r)}>
                          <Trash2 className="h-3.5 w-3.5" />
                          吊销
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 text-[12px] leading-relaxed text-slate-600">
        <p className="flex items-center gap-1.5 font-medium text-slate-700">
          <ShieldCheck className="h-3.5 w-3.5" />
          使用注意
        </p>
        <ul className="mt-1.5 space-y-1 pl-5" style={{ listStyleType: "disc" }}>
          <li>令牌的权限与你本人一致，不能超出你被授权的范围。</li>
          <li>所有通过令牌发起的查询都会记入审计日志，并标识是哪个令牌。</li>
          <li>令牌只在生成时显示一次；泄露后请在下方立即吊销并重新生成。</li>
        </ul>
      </div>

      {creating && (
        <CreateTokenDialog
          onClose={() => setCreating(false)}
          onCreated={(payload) => {
            setCreating(false);
            setCreated(payload);
            load();
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ 一次性展示 */

function CreatedTokenPanel({ payload, mcpUrl, onClose }: { payload: CreatedPayload; mcpUrl: string; onClose: () => void }) {
  const [copied, setCopied] = useState<"token" | "http" | "stdio" | null>(null);
  const httpConfig = JSON.stringify(
    {
      mcpServers: {
        abi: {
          type: "http",
          url: mcpUrl,
          headers: { Authorization: `Bearer ${payload.plain}` },
        },
      },
    },
    null,
    2,
  );
  const stdioConfig = JSON.stringify(
    {
      mcpServers: {
        abi: {
          command: "npx",
          args: ["tsx", "/绝对路径/abi/scripts/mcp-stdio.ts"],
          env: { ABI_MCP_TOKEN: payload.plain },
        },
      },
    },
    null,
    2,
  );

  const copy = async (text: string, which: "token" | "http" | "stdio") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(which);
      setTimeout(() => setCopied(null), 1800);
    } catch {
      /* 剪贴板不可用时静默失败 */
    }
  };

  return (
    <div className="rounded-xl border-2 border-amber-300 bg-amber-50/70 p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <div>
            <p className="text-[13px] font-semibold text-amber-900">令牌已生成，请立即复制保存</p>
            <p className="mt-0.5 text-[12px] text-amber-800">
              出于安全考虑，离开本页后<span className="font-semibold">再也看不到</span>这串明文，只能重新生成。
            </p>
          </div>
        </div>
        <button type="button" onClick={onClose} className="rounded p-1 text-amber-700 hover:bg-amber-100" aria-label="关闭">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-3 flex items-center gap-2 rounded-lg border border-amber-300 bg-white px-3 py-2">
        <code className="num min-w-0 flex-1 break-all text-[12.5px] text-slate-800">{payload.plain}</code>
        <button type="button" className="btn-secondary btn-sm shrink-0" onClick={() => copy(payload.plain, "token")}>
          {copied === "token" ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
          {copied === "token" ? "已复制" : "复制"}
        </button>
      </div>

      <div className="mt-3 space-y-2">
        <ConfigBlock
          title="方式一：远程 MCP（Claude Code / Cursor 等，推荐）"
          config={httpConfig}
          copied={copied === "http"}
          onCopy={() => copy(httpConfig, "http")}
        />
        <ConfigBlock
          title="方式二：本地 stdio（Claude Desktop 等）"
          config={stdioConfig}
          copied={copied === "stdio"}
          onCopy={() => copy(stdioConfig, "stdio")}
        />
      </div>
    </div>
  );
}

function ConfigBlock({
  title,
  config,
  copied,
  onCopy,
}: {
  title: string;
  config: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white">
      <div className="flex items-center justify-between px-2.5 py-1.5">
        <span className="flex items-center gap-1.5 text-[11.5px] font-medium text-slate-600">
          <Terminal className="h-3 w-3" />
          {title}
        </span>
        <button type="button" onClick={onCopy} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100 hover:text-slate-800">
          {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="num max-h-[180px] overflow-auto border-t border-slate-100 bg-slate-50 px-2.5 py-2 text-[11px] leading-relaxed text-slate-700">
        {config}
      </pre>
    </div>
  );
}

/* ------------------------------------------------------------------ 新建对话框 */

function CreateTokenDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (p: CreatedPayload) => void }) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [ttlDays, setTtlDays] = useState(90);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      const res = await api<CreatedPayload>("/api/tokens", {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), note: note.trim() || undefined, ttlDays }),
      });
      onCreated(res);
    } catch (err) {
      toast.push({ kind: "error", title: "生成失败", description: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" onClick={onClose}>
      <form
        onSubmit={submit}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-xl bg-white shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h2 className="text-[14px] font-semibold">生成访问令牌</h2>
          <button type="button" onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-100" aria-label="关闭">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="space-y-3 p-4">
          <div>
            <label className="label" htmlFor="pat-name">
              名称
            </label>
            <input
              id="pat-name"
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：Claude Code 本地"
              maxLength={60}
              autoFocus
            />
            <p className="mt-1 text-[11px] text-slate-500">用于在列表和审计日志里分辨是哪个客户端在用。</p>
          </div>
          <div>
            <label className="label" htmlFor="pat-note">
              备注（可选）
            </label>
            <input
              id="pat-note"
              className="input"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="例如：给数据团队临时用的"
              maxLength={200}
            />
          </div>
          <div>
            <label className="label" htmlFor="pat-ttl">
              有效期
            </label>
            <select id="pat-ttl" className="select w-full" value={ttlDays} onChange={(e) => setTtlDays(Number(e.target.value))}>
              {TTL_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <p className="mt-1 flex items-center gap-1 text-[11px] text-slate-500">
              <Clock className="h-3 w-3" />
              到期后自动失效，需要重新生成。
            </p>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-slate-200 px-4 py-3">
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn-primary" disabled={!name.trim() || busy}>
            {busy ? "生成中…" : "生成"}
          </button>
        </div>
      </form>
    </div>
  );
}

/* ------------------------------------------------------------------ 状态 */

function statusOf(r: TokenRow): { label: string; badge: string } {
  if (r.revokedAt) return { label: "已吊销", badge: "badge-red" };
  const now = Math.floor(Date.now() / 1000);
  if (r.expiresAt && r.expiresAt < now) return { label: "已过期", badge: "badge-slate" };
  if (r.expiresAt && r.expiresAt - now < 14 * 86400) return { label: "即将过期", badge: "badge-amber" };
  return { label: "有效", badge: "badge-green" };
}
