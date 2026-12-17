"use client";

/**
 * 系统设置页
 *
 * 只放「运行参数」相关的设置：检索 TopN。
 * 结果工作区连接串由部署环境（环境变量 / Docker Compose）提供，不再在页面里编辑；
 * 审计日志与架构说明在独立的「审计日志」页。
 */

import {
  Server,
  ShieldAlert,
  CheckCircle2,
  AlertTriangle,
  Database,
} from "lucide-react";
import { PageHeader } from "@/components/ui/primitives";
import { RecallSettingsPanel } from "./recall-settings-panel";
import { QueryLimitsPanel } from "./query-limits-panel";
import { cn } from "@/components/ui/cn";

export function SettingsPage({
  system,
  canEditSettings,
}: {
  system: {
    version: string;
    node: string;
    database: string;
    secretConfigured: boolean;
    users: number;
    permissions: number;
    runs: Record<string, number>;
  };
  /** 是否有「维护系统设置」权限 */
  canEditSettings: boolean;
}) {
  return (
    <div>
      <PageHeader title="系统设置" description="检索召回、查询行数与看板时间限制；上方展示当前运行环境状态。" />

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
          <p className="mt-1.5 truncate font-mono text-[11.5px] text-slate-600">{system.database}</p>
          <p className="mt-0.5 text-[11.5px] text-slate-500">
            {system.users} 个用户 · {system.permissions} 项权限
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

      <div className="mt-3">
        <div className="space-y-4">
          <RecallSettingsPanel canEdit={canEditSettings} />
          <QueryLimitsPanel canEdit={canEditSettings} />
        </div>
      </div>
    </div>
  );
}
