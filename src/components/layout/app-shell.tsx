"use client";

import { useEffect, useCallback, useState, useMemo } from "react";
import { usePathname, useRouter } from "next/navigation";
import Link from "next/link";
import {
  LayoutDashboard,
  BarChart3,
  Gauge,
  Database,
  Layers,
  Network,
  Tags,
  BookOpen,
  ShieldCheck,
  Sparkles,
  Users,
  Cpu,
  History,
  Settings2,
  ScrollText,
  KeyRound,
  LogOut,
  X,
  Menu,
} from "lucide-react";
import { cn } from "@/components/ui/cn";
import type { Permission } from "@/server/validation";

export type NavUser = { id: string; name: string; email: string; isAdmin: boolean; permissions: Permission[]; roleNames: string[] };

type NavItem = { href: string; label: string; icon: React.ComponentType<{ className?: string }>; perm?: Permission; badge?: string };
type NavGroup = { title: string; items: NavItem[] };

const NAV: NavGroup[] = [
  {
    title: "工作台",
    items: [
      { href: "/", label: "总览", icon: LayoutDashboard },
      { href: "/charts", label: "图表库", icon: BarChart3 },
      { href: "/platform", label: "平台概况", icon: Gauge },
      { href: "/chat", label: "智能问数", icon: Sparkles, perm: "ask:use" },
      { href: "/history", label: "问数记录", icon: History, perm: "audit:read" },
    ],
  },
  {
    title: "数据资产",
    items: [
      // 拆分职责：数据源管接入/连接/扫描；元数据配置管表与字段的治理
      { href: "/sources", label: "数据源", icon: Database, perm: "source:read" },
      { href: "/metadata", label: "元数据配置", icon: Layers, perm: "catalog:read" },
      { href: "/metadata/recall", label: "检索召回调试", icon: Sparkles, perm: "catalog:read" },
    ],
  },
  {
    title: "数据治理",
    items: [
      // 业务域与标签是两件正交的事：域是表级（问数的检索导航），标签是字段级（字段的业务含义）
      { href: "/domains", label: "业务域", icon: Network, perm: "catalog:read" },
      { href: "/tags", label: "标签管理", icon: Tags, perm: "catalog:read" },
      { href: "/metrics", label: "业务口径", icon: BookOpen, perm: "metric:read" },
    ],
  },
  {
    title: "系统管理",
    items: [
      { href: "/admin/users", label: "用户与角色", icon: Users, perm: "user:read" },
      { href: "/admin/models", label: "模型管理", icon: Cpu, perm: "model:write" },
      // 运行参数（检索 / 结果工作区）与审计日志拆成两个入口：
      // 前者要的是 settings:write，后者要的是 audit:read，不再互相卡权限
      { href: "/admin/settings", label: "系统设置", icon: Settings2, perm: "settings:write" },
      { href: "/admin/audit", label: "审计日志", icon: ScrollText, perm: "audit:read" },
      // 个人设置：与「系统管理」区分开 —— 这是每个用户自己的凭证，不需要管理员权限
      { href: "/settings/tokens", label: "访问令牌", icon: KeyRound },
    ],
  },
];

export function AppShell({ user, children }: { user: NavUser; children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();

  const logout = useCallback(async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    router.replace("/login");
    router.refresh();
  }, [router]);

  const canSee = (perm?: Permission) => !perm || user.isAdmin || user.permissions.includes(perm);

  const [mobileOpen, setMobileOpen] = useState(false);

  useEffect(() => setMobileOpen(false), [pathname]);

  /**
   * 当前高亮的菜单项：取**最长前缀匹配**的那一个。
   *
   * 直接用 `pathname.startsWith(href)` 会让父子路径同时高亮
   * （访问 `/metadata/recall` 时，`/metadata` 与 `/metadata/recall` 都命中）；
   * 换成「只认最长匹配」后，子页面只高亮自己，父级页面（如 `/metadata/ds_xxx`）仍高亮父项。
   */
  const activeHref = useMemo(() => {
    if (pathname === "/") return "/";
    const hrefs = NAV.flatMap((g) => g.items.map((i) => i.href)).filter((h) => h !== "/" && pathname.startsWith(h));
    if (hrefs.length === 0) return "";
    return hrefs.reduce((a, b) => (b.length > a.length ? b : a));
  }, [pathname]);

  const nav = (
    <nav className="flex h-full flex-col" aria-label="主导航">
      <div className="flex h-14 items-center gap-2.5 px-4">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-800 text-white shadow-sm">
          <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M4 18 12 4l8 14" />
            <path d="M7.6 14.5h8.8" />
          </svg>
        </div>
        <div className="min-w-0">
          <p className="text-[14px] font-semibold leading-none tracking-tight text-slate-900">ABI</p>
          <p className="mt-1 text-[10.5px] leading-none text-slate-500">治理 · 问数一体化平台</p>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-2.5 pb-4">
        {NAV.map((group) => {
          const items = group.items.filter((i) => canSee(i.perm));
          if (items.length === 0) return null;
          return (
            <div key={group.title} className="mb-4">
              <p className="px-2.5 pb-1.5 pt-2 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-slate-400">
                {group.title}
              </p>
              <ul className="space-y-0.5">
                {items.map((item) => {
                  const active = item.href === activeHref;
                  const Icon = item.icon;
                  return (
                    <li key={item.href}>
                      <Link
                        href={item.href}
                        aria-current={active ? "page" : undefined}
                        className={cn(
                          "group flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-[13px] font-medium transition-colors duration-150",
                          active
                            ? "bg-brand-800 text-white shadow-sm"
                            : "text-slate-600 hover:bg-slate-100 hover:text-slate-900",
                        )}
                      >
                        <Icon className={cn("h-4 w-4 shrink-0", active ? "text-white" : "text-slate-400 group-hover:text-slate-600")} />
                        <span className="truncate">{item.label}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>

      <div className="border-t border-slate-200 p-2.5">
        <div className="flex items-center gap-2.5 rounded-lg px-1.5 py-1.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-brand-700 to-brand-500 text-[12px] font-semibold text-white">
            {user.name.slice(0, 1)}
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12.5px] font-medium text-slate-900">{user.name}</p>
            <p className="truncate text-[11px] text-slate-500">
              {user.isAdmin ? "超级管理员" : user.roleNames.join(" · ") || "未分配角色"}
            </p>
          </div>
          <button
            type="button"
            onClick={logout}
            className="rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
            title="退出登录"
            aria-label="退出登录"
          >
            <LogOut className="h-4 w-4" />
          </button>
        </div>
      </div>
    </nav>
  );

  return (
    <div className="min-h-screen">
      {/* 桌面侧栏 */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-[232px] border-r border-slate-200 bg-white lg:block">
        {nav}
      </aside>

      {/* 移动端顶栏 */}
      <div className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-slate-200 bg-white/95 px-3 backdrop-blur lg:hidden">
        <button
          type="button"
          onClick={() => setMobileOpen(true)}
          className="rounded-lg p-2 text-slate-600 hover:bg-slate-100"
          aria-label="打开导航"
        >
          <Menu className="h-5 w-5" />
        </button>
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-brand-800 text-white">
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M4 18 12 4l8 14" />
              <path d="M7.6 14.5h8.8" />
            </svg>
          </div>
          <span className="text-[14px] font-semibold">ABI</span>
        </div>
        <div className="w-9" />
      </div>

      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-slate-900/40" onClick={() => setMobileOpen(false)} aria-hidden />
          <div className="absolute inset-y-0 left-0 w-[260px] bg-white shadow-pop">
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              className="absolute right-2 top-2 rounded-lg p-2 text-slate-500 hover:bg-slate-100"
              aria-label="关闭导航"
            >
              <X className="h-4 w-4" />
            </button>
            {nav}
          </div>
        </div>
      )}

      <main id="main" className="lg:pl-[232px]">
        <div className="mx-auto px-4 py-5 sm:px-6 lg:px-7">{children}</div>
      </main>
    </div>
  );
}
