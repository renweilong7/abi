"use client";

import { useState } from "react";
import {
  ScrollText,
  Server,
  ShieldAlert,
  CheckCircle2,
  AlertTriangle,
  Settings2,
  KeyRound,
  Database,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { PageHeader, EmptyState, Tabs } from "@/components/ui/primitives";
import { RecallSettingsPanel } from "./recall-settings-panel";
import { WorkspaceSettingsPanel } from "./workspace-settings-panel";
import { formatDateTime } from "@/lib/utils";
import { cn } from "@/components/ui/cn";

type Log = { id: string; actorName: string; action: string; targetType: string; targetId: string; detail: string; createdAt: number };

const ACTION_LABEL: Record<string, string> = {
  "login": "登录",
  "datasource.create": "新增数据源",
  "datasource.update": "修改数据源",
  "datasource.delete": "删除数据源",
  "scan.run": "执行扫描",
  "metric.create": "新增指标",
  "metric.update": "修改指标",
  "metric.delete": "删除指标",
  "quality.create": "新增质量规则",
  "quality.run": "执行质量规则",
  "semantic.auto_discover": "自动发现关联",
  "semantic.add": "纳入问数召回",
  "semantic.remove": "移出问数召回",
  "relation.create": "新建关联关系",
  "relation.update": "修改关联关系",
  "relation.delete": "删除关联关系",
  "relation.enable": "启用关联关系",
  "relation.disable": "停用关联关系",
  "relation.sync_fk": "同步源库外键",
  "user.create": "新增用户",
  "user.update": "修改用户",
  "user.delete": "删除用户",
  "role.create": "新增角色",
  "role.delete": "删除角色",
  "scope.create": "新增数据范围",
  "scope.delete": "删除数据范围",
  "grant.create": "新增授权",
  "grant.delete": "删除授权",
  "model.create": "新增模型",
  "model.delete": "删除模型",
};

export function SettingsPage({
  logs,
  system,
  isAdmin,
  currentUserId,
  canEditSettings,
}: {
  logs: Log[];
  system: {
    version: string;
    node: string;
    dbFile: string;
    dbSize: string | null;
    secretConfigured: boolean;
    users: number;
    permissions: number;
    runs: Record<string, number>;
  };
  isAdmin: boolean;
  currentUserId: string;
  /** 是否有「维护系统设置」权限 */
  canEditSettings: boolean;
}) {
  const [tab, setTab] = useState("audit");
  const [q, setQ] = useState("");

  const filtered = logs.filter((l) => {
    if (!q) return true;
    const kw = q.toLowerCase();
    return l.actorName.toLowerCase().includes(kw) || l.action.toLowerCase().includes(kw) || (ACTION_LABEL[l.action] ?? "").includes(q) || l.detail.includes(q);
  });

  return (
    <div>
      <PageHeader title="审计与系统" description="所有治理与权限变更都会留痕；这里也可以查看运行环境的健康状态。" />

      <div className="mb-4 grid grid-cols-1 gap-3 lg:grid-cols-3">
        <section className="card p-4">
          <div className="flex items-center gap-2 text-[12.5px] font-medium text-slate-700">
            <ShieldAlert className={cn("h-4 w-4", system.secretConfigured ? "text-emerald-600" : "text-amber-600")} />
            加密密钥
          </div>
          {system.secretConfigured ? (
            <p className="mt-1.5 flex items-center gap-1 text-[12px] text-emerald-700">
              <CheckCircle2 className="h-3.5 w-3.5" />
              已通过 ABI_SECRET 配置
            </p>
          ) : (
            <div className="mt-1.5 text-[12px] leading-relaxed text-amber-800">
              <p className="flex items-center gap-1 font-medium">
                <AlertTriangle className="h-3.5 w-3.5" />
                正在使用开发默认密钥
              </p>
              <p className="mt-1 text-slate-500">
                生产环境请设置环境变量 <code className="font-mono">ABI_SECRET=一段足够长的随机字符串</code>，用于加密数据源密码与模型 API Key。
              </p>
            </div>
          )}
        </section>
        <section className="card p-4">
          <div className="flex items-center gap-2 text-[12.5px] font-medium text-slate-700">
            <Database className="h-4 w-4 text-slate-400" />
            平台元数据库
          </div>
          <p className="mt-1.5 truncate font-mono text-[11.5px] text-slate-600">{system.dbFile}</p>
          <p className="mt-0.5 text-[11.5px] text-slate-500">
            {system.dbSize ?? "—"} · {system.users} 个用户 · {system.permissions} 项权限
          </p>
        </section>
        <section className="card p-4">
          <div className="flex items-center gap-2 text-[12.5px] font-medium text-slate-700">
            <Server className="h-4 w-4 text-slate-400" />
            运行时
          </div>
          <p className="mt-1.5 text-[11.5px] text-slate-600">
            ABI v{system.version} · Node {system.node}
          </p>
          <p className="mt-0.5 text-[11.5px] text-slate-500">
            问数：成功 {system.runs.success ?? 0} / 拦截 {system.runs.blocked ?? 0} / 失败 {system.runs.error ?? 0}
          </p>
        </section>
      </div>

      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          { value: "settings", label: "检索设置", icon: <SlidersHorizontal className="h-3.5 w-3.5" /> },
          /**
           * 结果工作区单独成 tab：它此前和「检索设置」挤在一起，找「工作区配置」的人
           * 看到 tab 名是「检索设置」基本不会点进去（实测反馈）。
           */
          { value: "workspace", label: "结果工作区", icon: <Database className="h-3.5 w-3.5" /> },
          { value: "audit", label: "审计日志", count: logs.length, icon: <ScrollText className="h-3.5 w-3.5" /> },
          { value: "about", label: "架构说明", icon: <Settings2 className="h-3.5 w-3.5" /> },
        ]}
      />

      <div className="mt-3">
        {tab === "settings" && (
          <div className="space-y-4">
            <RecallSettingsPanel canEdit={canEditSettings} />
          </div>
        )}
        {tab === "workspace" && (
          <div className="space-y-4">
            <WorkspaceSettingsPanel canEdit={canEditSettings} />
          </div>
        )}
        {tab === "audit" &&
          (isAdmin ? (
            <>
              <div className="relative mb-3 max-w-md">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input className="input input-icon" placeholder="搜索操作人或动作" value={q} onChange={(e) => setQ(e.target.value)} aria-label="搜索审计日志" />
              </div>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>操作人</th>
                      <th>动作</th>
                      <th>对象</th>
                      <th>详情</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((l) => (
                      <tr key={l.id}>
                        <td className="whitespace-nowrap font-mono text-[11.5px] text-slate-500">{formatDateTime(l.createdAt)}</td>
                        <td className="text-slate-700">{l.actorName || "—"}</td>
                        <td>
                          <span className="badge-slate">{ACTION_LABEL[l.action] ?? l.action}</span>
                        </td>
                        <td className="text-[12px] text-slate-500">{l.targetType}</td>
                        <td className="max-w-[420px] truncate text-[12px] text-slate-600">{l.detail || l.targetId}</td>
                      </tr>
                    ))}
                    {filtered.length === 0 && (
                      <tr>
                        <td colSpan={5} className="py-10 text-center text-slate-400">
                          暂无审计记录
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <div className="card">
              <EmptyState icon={<ScrollText className="h-5 w-5" />} title="仅管理员可查看全局审计日志" description="你的个人问数记录可在「问数记录」中查看。" />
            </div>
          ))}

        {tab === "about" && (
          <div className="card space-y-4 p-5 text-[13px] leading-relaxed text-slate-600">
            <section>
              <h2 className="text-[14px] font-semibold text-slate-900">平台定位</h2>
              <p className="mt-1">
                ABI 把「数据治理」与「智能问数」做成一个闭环：治理资产（术语、指标口径、语义关联、质量规则、权限策略）不是文档，
                而是问数时的运行时上下文。问数引擎只看到你有权访问的表，并按已认证口径生成 SQL。
              </p>
            </section>
            <section>
              <h2 className="text-[14px] font-semibold text-slate-900">问数链路</h2>
              <ol className="mt-1 list-decimal space-y-0.5 pl-5">
                <li>数据授权：按角色 / 用户解析可见表集合（deny 优先）</li>
                <li>治理上下文检索：指标、术语、同义词、字段、表关联打分召回（中文二元组切分 + 权重打分）</li>
                <li>提示词构建：只下发召回的子集，附带方言语法要点与指标口径</li>
                <li>模型生成：输出结构化 JSON（SQL + 图表 + 口径解释）</li>
                <li>SQL 闸门：单条 SELECT、禁关键字、表级白名单、自动 LIMIT</li>
                <li>权限改写：行级 WHERE 注入（带表别名）+ 列级遮蔽 / 禁止</li>
                <li>执行与审计：只读执行，记录 SQL、耗时、tokens、命中的治理资产</li>
              </ol>
            </section>
            <section>
              <h2 className="text-[14px] font-semibold text-slate-900">权限模型</h2>
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                <li><b>角色权限</b>：18 项细粒度功能权限，多角色取并集，管理员全量</li>
                <li><b>数据集授权</b>：角色 / 用户 × 数据源 × 表模式，allow / deny</li>
                <li><b>数据范围</b>：行级过滤规则 + 列级遮蔽规则，可复用、可挂到授权或作为数据源默认</li>
              </ul>
            </section>
            <section>
              <h2 className="text-[14px] font-semibold text-slate-900">安全默认值</h2>
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                <li>数据源一律只读查询（ClickHouse readonly=1、PostgreSQL 只读事务）</li>
                <li>密码与 API Key 使用 AES-256-GCM 加密，接口只回传掩码</li>
                <li>未授权用户看不到数据源；越权 SQL 在闸门层直接拦截</li>
                <li>所有治理与权限变更写入审计日志</li>
              </ul>
            </section>
            <section className="flex items-start gap-2 rounded-lg bg-slate-50 px-3 py-2 text-[12px]">
              <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
              <span>当前登录用户：{currentUserId}</span>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
