"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, LockKeyhole, Mail, Sparkles, ShieldCheck, Network } from "lucide-react";
import { api, useToast } from "@/components/ui/toast";

export function LoginForm({ next }: { next: string }) {
  const router = useRouter();
  const toast = useToast();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await api("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
      router.replace(next.startsWith("/") ? next : "/");
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
      toast.push({ kind: "error", title: "登录失败", description: (err as Error).message });
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="grid min-h-screen lg:grid-cols-[1.05fr_1fr]">
      {/* 左侧品牌区 */}
      <div className="relative hidden overflow-hidden bg-brand-950 px-12 py-14 text-white lg:flex lg:flex-col lg:justify-between">
        <div
          className="pointer-events-none absolute inset-0 opacity-[0.18]"
          style={{
            backgroundImage:
              "radial-gradient(circle at 20% 20%, #3b82f6 0, transparent 45%), radial-gradient(circle at 80% 70%, #d97706 0, transparent 40%)",
          }}
          aria-hidden
        />
        <div
          className="pointer-events-none absolute inset-0 opacity-[0.07]"
          style={{
            backgroundImage:
              "linear-gradient(to right, #fff 1px, transparent 1px), linear-gradient(to bottom, #fff 1px, transparent 1px)",
            backgroundSize: "48px 48px",
          }}
          aria-hidden
        />
        <div className="relative">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-white/10 ring-1 ring-white/20">
              <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M4 18 12 4l8 14" />
                <path d="M7.6 14.5h8.8" />
              </svg>
            </div>
            <div>
              <p className="text-[15px] font-semibold leading-none">ABI</p>
              <p className="mt-1 text-[11px] text-white/60">Analytics · Business · Intelligence</p>
            </div>
          </div>
        </div>

        <div className="relative max-w-md">
          <h1 className="text-[30px] font-semibold leading-[1.25] tracking-tight">
            数据治理与智能问数，
            <br />
            <span className="text-amber-300">在同一个平台闭环。</span>
          </h1>
          <p className="mt-4 text-[14px] leading-relaxed text-white/70">
            连接 MySQL、PostgreSQL、ClickHouse 等多数据源，自动建立数据目录、
            业务术语、指标口径与语义关联；问数时自动带入治理上下文，
            结果可解释、可追溯、权限可控。
          </p>
          <ul className="mt-8 space-y-3.5">
            {[
              { icon: Network, title: "语义层驱动", desc: "指标 / 术语 / 同义词 / 表关联 → 模型只看到该看的东西" },
              { icon: ShieldCheck, title: "权限内建", desc: "角色 × 数据集授权 × 行级过滤 × 列级遮蔽" },
              { icon: Sparkles, title: "开箱即用", desc: "扫描即生成目录与治理建议，问数即刻可用" },
            ].map((f) => (
              <li key={f.title} className="flex gap-3">
                <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/10 ring-1 ring-white/15">
                  <f.icon className="h-4 w-4 text-amber-200" />
                </span>
                <div>
                  <p className="text-[13px] font-medium">{f.title}</p>
                  <p className="text-[12px] leading-relaxed text-white/55">{f.desc}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <p className="relative text-[11.5px] text-white/40">© {new Date().getFullYear()} ABI Platform · 数据不出域，查询只读</p>
      </div>

      {/* 右侧表单 */}
      <div className="flex items-center justify-center bg-slate-50 px-5 py-12">
        <div className="w-full max-w-[380px]">
          <div className="mb-8 lg:hidden">
            <div className="flex items-center gap-2">
              <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-800 text-white">
                <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M4 18 12 4l8 14" />
                  <path d="M7.6 14.5h8.8" />
                </svg>
              </div>
              <span className="text-[16px] font-semibold">ABI</span>
            </div>
          </div>
          <h2 className="text-[22px] font-semibold tracking-tight text-slate-900">登录工作台</h2>
          <p className="mt-1 text-[13px] text-slate-500">使用企业邮箱登录，权限由管理员分配。</p>

          <form onSubmit={submit} className="mt-7 space-y-4" noValidate>
            <div>
              <label htmlFor="email" className="label">
                邮箱
              </label>
              <div className="relative">
                <Mail className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  id="email"
                  type="email"
                  autoComplete="username"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="input input-icon"
                  placeholder="admin@abi.local"
                  aria-describedby={error ? "login-error" : undefined}
                />
              </div>
            </div>
            <div>
              <label htmlFor="password" className="label">
                密码
              </label>
              <div className="relative">
                <LockKeyhole className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  id="password"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="input input-icon"
                  placeholder="••••••••"
                />
              </div>
            </div>

            {error && (
              <p id="login-error" role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-[12.5px] text-red-700 ring-1 ring-inset ring-red-600/10">
                {error}
              </p>
            )}

            <button type="submit" disabled={loading} className="btn-primary w-full">
              {loading && <Loader2 className="h-4 w-4 animate-spin" />}
              {loading ? "登录中…" : "登录"}
            </button>
          </form>

          <div className="mt-8 rounded-xl border border-dashed border-slate-300 bg-white p-3.5">
            <p className="text-[11.5px] font-medium text-slate-500">演示账号（初始化后可改密码）</p>
            <div className="mt-2 grid grid-cols-1 gap-1.5 text-[12px]">
              {[
                ["管理员", "admin@abi.local", "admin123", "全部权限"],
                ["数据分析师", "analyst@abi.local", "analyst123", "问数 + 治理编辑"],
                ["华东业务", "east@abi.local", "east123", "问数（仅华东数据）"],
                ["只读访客", "viewer@abi.local", "viewer123", "仅目录浏览"],
              ].map(([role, mail, pwd, note]) => (
                <button
                  key={mail}
                  type="button"
                  onClick={() => {
                    setEmail(mail);
                    setPassword(pwd);
                    setError(null);
                  }}
                  className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left hover:bg-slate-50"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="w-[64px] shrink-0 text-slate-500">{role}</span>
                    <span className="truncate font-mono text-[11.5px] text-slate-700">{mail}</span>
                    <span className="shrink-0 font-mono text-[11px] text-slate-400">/ {pwd}</span>
                  </span>
                  <span className="shrink-0 text-[11px] text-slate-400">{note}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
