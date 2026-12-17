"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Users,
  ShieldCheck,
  KeyRound,
  Database,
  Plus,
  Pencil,
  Trash2,
  Loader2,
  Save,
  Check,
  Lock,
  Filter,
  EyeOff,
  UserPlus,
  Crown,
} from "lucide-react";
import { PageHeader, EmptyState, Tabs, Badge } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { Field } from "@/components/ui/primitives";
import { Select, Switch } from "@/components/ui/select";
import { api, useToast } from "@/components/ui/toast";
import { cn } from "@/components/ui/cn";

type User = { id: string; email: string; name: string; status: string; isAdmin: boolean; roleIds: string[]; createdAt: number };
type Role = { id: string; key: string; name: string; description: string; permissions: string[]; isSystem: boolean; memberCount: number };
type RowRule = { datasourceId: string; table: string; column: string; operator: string; values: string[] };
type ColumnRule = { datasourceId: string; table: string; column: string; action: string };
type Scope = { id: string; name: string; description: string; rowRules: RowRule[]; columnRules: ColumnRule[] };
type Grant = {
  id: string;
  subjectType: string;
  subjectId: string;
  subjectName: string;
  datasourceId: string;
  datasourceName: string;
  tablePattern: string;
  effect: string;
  scopeId: string | null;
};
type Datasource = { id: string; name: string; type: string; tables: number };

const PERM_GROUPS: { title: string; keys: string[] }[] = [
  { title: "数据问数", keys: ["ask:use", "sandbox:use", "data:export", "audit:read"] },
  { title: "数据资产", keys: ["catalog:read", "catalog:write", "source:read", "source:write", "scan:run", "semantic:read", "semantic:write"] },
  { title: "数据治理", keys: ["metric:read", "metric:write", "quality:read", "quality:write"] },
  { title: "系统管理", keys: ["user:read", "user:write", "model:write", "settings:write"] },
];

export function AccessPage({
  users,
  roles,
  scopes,
  grants,
  datasources,
  permissions,
  currentUserId,
  canWrite,
}: {
  users: User[];
  roles: Role[];
  scopes: Scope[];
  grants: Grant[];
  datasources: Datasource[];
  permissions: { key: string; label: string }[];
  currentUserId: string;
  canWrite: boolean;
}) {
  const [tab, setTab] = useState("users");
  return (
    <div>
      <PageHeader
        title="用户与角色"
        description="三层权限模型：角色权限（能做什么）→ 数据集授权（能看哪些表）→ 数据范围（能看哪些行、哪些列）。"
      />
      <div className="mb-4">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { value: "users", label: "用户", count: users.length, icon: <Users className="h-3.5 w-3.5" /> },
            { value: "roles", label: "角色与权限", count: roles.length, icon: <ShieldCheck className="h-3.5 w-3.5" /> },
            { value: "grants", label: "数据集授权", count: grants.length, icon: <Database className="h-3.5 w-3.5" /> },
            { value: "scopes", label: "数据范围", count: scopes.length, icon: <Filter className="h-3.5 w-3.5" /> },
          ]}
        />
      </div>
      {tab === "users" && <UsersTab users={users} roles={roles} permissions={permissions} canWrite={canWrite} currentUserId={currentUserId} />}
      {tab === "roles" && <RolesTab roles={roles} permissions={permissions} canWrite={canWrite} />}
      {tab === "grants" && <GrantsTab grants={grants} users={users} roles={roles} scopes={scopes} datasources={datasources} canWrite={canWrite} />}
      {tab === "scopes" && <ScopesTab scopes={scopes} datasources={datasources} canWrite={canWrite} />}
    </div>
  );
}

/* ------------------------------------------------------------------ 用户 */

function UsersTab({
  users,
  roles,
  permissions,
  canWrite,
  currentUserId,
}: {
  users: User[];
  roles: Role[];
  permissions: { key: string; label: string }[];
  canWrite: boolean;
  currentUserId: string;
}) {
  const router = useRouter();
  const toast = useToast();
  const [modal, setModal] = useState<{ mode: "create" | "edit"; user?: User } | null>(null);
  const roleById = new Map(roles.map((r) => [r.id, r]));

  async function remove(u: User) {
    if (!confirm(`删除用户「${u.name}」？`)) return;
    try {
      await api(`/api/admin/users?id=${u.id}`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已删除" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  return (
    <>
      {canWrite && (
        <div className="mb-3 flex justify-end">
          <button type="button" className="btn-primary" onClick={() => setModal({ mode: "create" })}>
            <UserPlus className="h-4 w-4" />
            新增用户
          </button>
        </div>
      )}
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>用户</th>
              <th>角色</th>
              <th>有效权限</th>
              <th>状态</th>
              {canWrite && <th />}
            </tr>
          </thead>
          <tbody>
            {users.map((u) => {
              const perms = new Set<string>();
              for (const rid of u.roleIds) for (const p of roleById.get(rid)?.permissions ?? []) perms.add(p);
              return (
                <tr key={u.id}>
                  <td>
                    <div className="flex items-center gap-2">
                      <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-50 text-[11px] font-semibold text-brand-800">
                        {u.name.slice(0, 1)}
                      </div>
                      <div className="min-w-0">
                        <p className="flex items-center gap-1 text-[13px] font-medium text-slate-900">
                          {u.name}
                          {u.isAdmin && <Crown className="h-3.5 w-3.5 text-amber-500" aria-label="管理员" />}
                        </p>
                        <p className="truncate font-mono text-[11px] text-slate-400">{u.email}</p>
                      </div>
                    </div>
                  </td>
                  <td>
                    <div className="flex flex-wrap gap-1">
                      {u.roleIds.length === 0 && <span className="text-[12px] text-slate-400">未分配</span>}
                      {u.roleIds.map((rid) => (
                        <span key={rid} className="badge-blue">
                          {roleById.get(rid)?.name ?? "?"}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>
                    {u.isAdmin ? <span className="badge-amber">全部权限</span> : <span className="text-[12px] text-slate-500">{perms.size} 项</span>}
                  </td>
                  <td>{u.status === "active" ? <span className="badge-green">启用</span> : <span className="badge-slate">停用</span>}</td>
                  {canWrite && (
                    <td className="text-right">
                      <div className="flex items-center justify-end gap-1">
                        <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => setModal({ mode: "edit", user: u })} aria-label="编辑">
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm px-1.5 text-red-600 hover:bg-red-50 disabled:opacity-30"
                          onClick={() => remove(u)}
                          disabled={u.id === currentUserId}
                          aria-label="删除"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <UserModal
        open={Boolean(modal)}
        mode={modal?.mode ?? "create"}
        user={modal?.user}
        roles={roles}
        permissions={permissions}
        onClose={() => setModal(null)}
        onSaved={() => {
          setModal(null);
          router.refresh();
        }}
      />
    </>
  );
}

function UserModal({
  open,
  mode,
  user,
  roles,
  permissions,
  onClose,
  onSaved,
}: {
  open: boolean;
  mode: "create" | "edit";
  user?: User;
  roles: Role[];
  permissions: { key: string; label: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState({ name: "", email: "", password: "", status: "active", isAdmin: false, roleIds: [] as string[] });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(
      user
        ? { name: user.name, email: user.email, password: "", status: user.status, isAdmin: user.isAdmin, roleIds: user.roleIds }
        : { name: "", email: "", password: "", status: "active", isAdmin: false, roleIds: [] },
    );
  }, [open, user]);

  const effective = new Set<string>();
  for (const rid of form.roleIds) for (const p of roles.find((r) => r.id === rid)?.permissions ?? []) effective.add(p);

  async function save() {
    setSaving(true);
    try {
      if (mode === "edit" && user) {
        await api("/api/admin/users", {
          method: "PATCH",
          body: JSON.stringify({
            id: user.id,
            name: form.name,
            email: form.email,
            status: form.status,
            isAdmin: form.isAdmin,
            roleIds: form.roleIds,
            ...(form.password ? { password: form.password } : {}),
          }),
        });
      } else {
        await api("/api/admin/users", { method: "POST", body: JSON.stringify(form) });
      }
      toast.push({ kind: "success", title: mode === "edit" ? "用户已更新" : "用户已创建" });
      onSaved();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={mode === "edit" ? `编辑用户 · ${user?.name}` : "新增用户"}
      description="权限 = 角色权限的并集；管理员拥有全部权限。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={saving || !form.name || !form.email}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            保存
          </button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="姓名" required>
          <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </Field>
        <Field label="邮箱" required>
          <input className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        </Field>
        <Field label={mode === "edit" ? "重置密码（留空不修改）" : "初始密码"} required={mode === "create"}>
          <input className="input" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" />
        </Field>
        <Field label="状态">
          <Select
            value={form.status}
            onChange={(v) => setForm({ ...form, status: v })}
            options={[
              { value: "active", label: "启用" },
              { value: "disabled", label: "停用" },
            ]}
          />
        </Field>
        <div className="sm:col-span-2">
          <label className="label">角色</label>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {roles.map((r) => {
              const checked = form.roleIds.includes(r.id);
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() =>
                    setForm({ ...form, roleIds: checked ? form.roleIds.filter((x) => x !== r.id) : [...form.roleIds, r.id] })
                  }
                  className={cn(
                    "flex items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors",
                    checked ? "border-brand-700 bg-brand-50/60" : "border-slate-200 hover:border-slate-300",
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border",
                      checked ? "border-brand-800 bg-brand-800 text-white" : "border-slate-300",
                    )}
                  >
                    {checked && <Check className="h-2.5 w-2.5" />}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[12.5px] font-medium text-slate-800">{r.name}</span>
                    <span className="block text-[11px] leading-relaxed text-slate-500">{r.description}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="sm:col-span-2">
          <Switch
            checked={form.isAdmin}
            onChange={(v) => setForm({ ...form, isAdmin: v })}
            label="超级管理员"
            description="拥有全部权限，且不受数据集授权与数据范围限制（仅用于平台运维）"
          />
        </div>
        <div className="rounded-lg bg-slate-50 px-3 py-2 sm:col-span-2">
          <p className="text-[11.5px] font-medium text-slate-600">有效权限（{form.isAdmin ? "全部" : effective.size}）</p>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {form.isAdmin ? (
              <span className="badge-amber">全部权限</span>
            ) : effective.size === 0 ? (
              <span className="text-[11.5px] text-slate-400">未选择角色</span>
            ) : (
              permissions.filter((p) => effective.has(p.key)).map((p) => (
                <span key={p.key} className="badge-slate">
                  {p.label}
                </span>
              ))
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ 角色 */

function RolesTab({ roles, permissions, canWrite }: { roles: Role[]; permissions: { key: string; label: string }[]; canWrite: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [editing, setEditing] = useState<Role | null>(null);
  const [creating, setCreating] = useState(false);

  async function remove(r: Role) {
    if (!confirm(`删除角色「${r.name}」？`)) return;
    try {
      await api(`/api/admin/users?id=${r.id}&what=role`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已删除" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  return (
    <>
      {canWrite && (
        <div className="mb-3 flex justify-end">
          <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" />
            新增角色
          </button>
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {roles.map((r) => (
          <article key={r.id} className="card p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-1.5 text-[14px] font-semibold text-slate-900">
                  {r.name}
                  {r.isSystem && <Lock className="h-3.5 w-3.5 text-slate-400" aria-label="系统内置" />}
                </h3>
                <p className="font-mono text-[11px] text-slate-400">{r.key}</p>
              </div>
              <Badge tone="slate">{r.memberCount} 人</Badge>
            </div>
            <p className="mt-1.5 text-[12px] leading-relaxed text-slate-600">{r.description}</p>
            <div className="mt-2 flex flex-wrap gap-1">
              {r.permissions.length === permissions.length ? (
                <span className="badge-amber">全部权限</span>
              ) : (
                PERM_GROUPS.map((g) => {
                  const n = g.keys.filter((k) => r.permissions.includes(k)).length;
                  if (!n) return null;
                  return (
                    <span key={g.title} className="badge-slate">
                      {g.title} {n}/{g.keys.length}
                    </span>
                  );
                })
              )}
            </div>
            {canWrite && (
              <div className="mt-3 flex justify-end gap-1 border-t border-slate-100 pt-2.5">
                <button type="button" className="btn-ghost btn-sm" onClick={() => setEditing(r)}>
                  <Pencil className="h-3.5 w-3.5" />
                  编辑权限
                </button>
                {!r.isSystem && (
                  <button type="button" className="btn-ghost btn-sm text-red-600 hover:bg-red-50" onClick={() => remove(r)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}
          </article>
        ))}
      </div>
      <RoleModal
        open={creating || Boolean(editing)}
        role={editing}
        permissions={permissions}
        onClose={() => {
          setCreating(false);
          setEditing(null);
        }}
        onSaved={() => {
          setCreating(false);
          setEditing(null);
          router.refresh();
        }}
      />
    </>
  );
}

function RoleModal({
  open,
  role,
  permissions,
  onClose,
  onSaved,
}: {
  open: boolean;
  role: Role | null;
  permissions: { key: string; label: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState({ key: "", name: "", description: "", permissions: [] as string[] });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(
      role
        ? { key: role.key, name: role.name, description: role.description, permissions: role.permissions }
        : { key: "", name: "", description: "", permissions: [] },
    );
  }, [open, role]);

  const toggle = (k: string) =>
    setForm({ ...form, permissions: form.permissions.includes(k) ? form.permissions.filter((x) => x !== k) : [...form.permissions, k] });

  async function save() {
    setSaving(true);
    try {
      if (role) await api("/api/admin/users", { method: "PATCH", body: JSON.stringify({ id: role.id, action: "role", ...form }) });
      else await api("/api/admin/users", { method: "POST", body: JSON.stringify({ action: "role", ...form }) });
      toast.push({ kind: "success", title: role ? "角色已更新" : "角色已创建" });
      onSaved();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={role ? `编辑角色 · ${role.name}` : "新增角色"}
      description="勾选该角色可以执行的平台操作；数据可见范围请到「数据集授权」中配置。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={saving || !form.name || !form.key}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            保存
          </button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
        <Field label="角色名称" required>
          <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="区域运营" />
        </Field>
        <Field label="标识" required hint="英文小写">
          <input
            className="input font-mono"
            value={form.key}
            onChange={(e) => setForm({ ...form, key: e.target.value })}
            disabled={role?.isSystem}
            placeholder="region_ops"
          />
        </Field>
        <Field label="描述">
          <input className="input" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </Field>
      </div>

      <div className="mt-4 space-y-3">
        {PERM_GROUPS.map((g) => {
          const items = permissions.filter((p) => g.keys.includes(p.key));
          const allChecked = items.every((p) => form.permissions.includes(p.key));
          return (
            <div key={g.title} className="rounded-lg border border-slate-200">
              <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/70 px-3 py-1.5">
                <p className="text-[12px] font-semibold text-slate-600">{g.title}</p>
                <button
                  type="button"
                  className="text-[11.5px] text-brand-700 hover:underline"
                  onClick={() =>
                    setForm({
                      ...form,
                      permissions: allChecked
                        ? form.permissions.filter((p) => !g.keys.includes(p))
                        : Array.from(new Set([...form.permissions, ...g.keys])),
                    })
                  }
                >
                  {allChecked ? "全不选" : "全选"}
                </button>
              </div>
              <div className="grid grid-cols-1 gap-1 p-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {items.map((p) => {
                  const checked = form.permissions.includes(p.key);
                  return (
                    <label key={p.key} className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 hover:bg-slate-50">
                      <input type="checkbox" checked={checked} onChange={() => toggle(p.key)} className="h-3.5 w-3.5 accent-brand-800" />
                      <span className="text-[12px] text-slate-700">{p.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ 数据集授权 */

function GrantsTab({
  grants,
  users,
  roles,
  scopes,
  datasources,
  canWrite,
}: {
  grants: Grant[];
  users: User[];
  roles: Role[];
  scopes: Scope[];
  datasources: Datasource[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ subjectType: "role", subjectId: "", datasourceId: "", tablePattern: "*", effect: "allow", scopeId: "" });

  async function add() {
    try {
      await api("/api/admin/users", {
        method: "POST",
        body: JSON.stringify({ action: "grant", ...form, scopeId: form.scopeId || null }),
      });
      toast.push({ kind: "success", title: "授权已添加" });
      setOpen(false);
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "添加失败", description: (e as Error).message });
    }
  }

  async function remove(g: Grant) {
    if (!confirm(`移除「${g.subjectName}」对 ${g.datasourceName} 的授权？`)) return;
    try {
      await api(`/api/admin/users?id=${g.id}&what=grant`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已移除" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "移除失败", description: (e as Error).message });
    }
  }

  return (
    <>
      <div className="mb-3 flex items-start gap-2 rounded-xl border border-blue-200 bg-blue-50/60 px-3.5 py-2.5 text-[12px] leading-relaxed text-blue-900">
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
        <span>
          授权决定“能不能问这张表”。<b>deny 优先于 allow</b>；未授权任何表时该数据源对用户不可见。表名支持通配符（如 <code className="font-mono">dim_*</code>）与
          <code className="font-mono">schema.table</code> 形式。
        </span>
      </div>
      {canWrite && (
        <div className="mb-3 flex justify-end">
          <button type="button" className="btn-primary" onClick={() => setOpen(true)}>
            <Plus className="h-4 w-4" />
            新增授权
          </button>
        </div>
      )}
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>授权对象</th>
              <th>数据源</th>
              <th>表范围</th>
              <th>数据范围</th>
              <th>效果</th>
              {canWrite && <th />}
            </tr>
          </thead>
          <tbody>
            {grants.length === 0 && (
              <tr>
                <td colSpan={canWrite ? 6 : 5} className="py-10 text-center text-slate-400">
                  还没有任何授权，普通用户将看不到数据
                </td>
              </tr>
            )}
            {grants.map((g) => (
              <tr key={g.id}>
                <td>
                  <span className={g.subjectType === "user" ? "badge-violet" : "badge-blue"}>{g.subjectType === "user" ? "用户" : "角色"}</span>
                  <span className="ml-1.5 font-mono text-[12px] text-slate-700">{g.subjectName}</span>
                </td>
                <td className="text-slate-700">{g.datasourceName}</td>
                <td className="font-mono text-[12px] text-slate-600">{g.tablePattern}</td>
                <td>
                  {g.scopeId ? (
                    <span className="badge-amber">{scopes.find((s) => s.id === g.scopeId)?.name ?? "?"}</span>
                  ) : (
                    <span className="text-[12px] text-slate-400">无限制</span>
                  )}
                </td>
                <td>{g.effect === "deny" ? <span className="badge-red">禁止</span> : <span className="badge-green">允许</span>}</td>
                {canWrite && (
                  <td className="text-right">
                    <button type="button" className="btn-ghost btn-sm px-1.5 text-red-600 hover:bg-red-50" onClick={() => remove(g)} aria-label="移除">
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="新增数据集授权"
        footer={
          <>
            <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>
              取消
            </button>
            <button type="button" className="btn-primary" onClick={add} disabled={!form.subjectId || !form.datasourceId}>
              添加
            </button>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <Field label="授权给">
            <Select
              value={form.subjectType}
              onChange={(v) => setForm({ ...form, subjectType: v, subjectId: "" })}
              options={[
                { value: "role", label: "角色" },
                { value: "user", label: "用户" },
              ]}
            />
          </Field>
          <Field label={form.subjectType === "role" ? "角色" : "用户"}>
            <Select
              value={form.subjectId}
              onChange={(v) => setForm({ ...form, subjectId: v })}
              searchable
              options={(form.subjectType === "role" ? roles.map((r) => ({ value: r.id, label: r.name })) : users.map((u) => ({ value: u.id, label: u.name, hint: u.email })))}
            />
          </Field>
          <Field label="数据源">
            <Select
              value={form.datasourceId}
              onChange={(v) => setForm({ ...form, datasourceId: v })}
              options={datasources.map((d) => ({ value: d.id, label: d.name, hint: `${d.tables} 张表` }))}
            />
          </Field>
          <Field label="表范围" hint="* 表示整库；支持 dim_* 或 schema.table">
            <input className="input font-mono" value={form.tablePattern} onChange={(e) => setForm({ ...form, tablePattern: e.target.value })} />
          </Field>
          <Field label="效果">
            <Select
              value={form.effect}
              onChange={(v) => setForm({ ...form, effect: v })}
              options={[
                { value: "allow", label: "允许" },
                { value: "deny", label: "禁止（优先级更高）" },
              ]}
            />
          </Field>
          <Field label="数据范围">
            <Select
              value={form.scopeId}
              onChange={(v) => setForm({ ...form, scopeId: v })}
              options={[{ value: "", label: "无限制" }, ...scopes.map((s) => ({ value: s.id, label: s.name, hint: s.description }))]}
            />
          </Field>
        </div>
      </Modal>
    </>
  );
}

/* ------------------------------------------------------------------ 数据范围 */

function ScopesTab({ scopes, datasources, canWrite }: { scopes: Scope[]; datasources: Datasource[]; canWrite: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [editing, setEditing] = useState<Scope | null>(null);
  const [creating, setCreating] = useState(false);

  async function remove(s: Scope) {
    if (!confirm(`删除数据范围「${s.name}」？引用它的授权与数据源默认范围会被清空。`)) return;
    try {
      await api(`/api/admin/users?id=${s.id}&what=scope`, { method: "DELETE" });
      toast.push({ kind: "success", title: "已删除" });
      router.refresh();
    } catch (e) {
      toast.push({ kind: "error", title: "删除失败", description: (e as Error).message });
    }
  }

  const dsName = (id: string) => datasources.find((d) => d.id === id)?.name ?? "?";

  return (
    <>
      {canWrite && (
        <div className="mb-3 flex justify-end">
          <button type="button" className="btn-primary" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" />
            新增数据范围
          </button>
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {scopes.map((s) => (
          <article key={s.id} className="card p-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-[14px] font-semibold text-slate-900">{s.name}</h3>
                <p className="mt-0.5 text-[12px] text-slate-500">{s.description}</p>
              </div>
              {canWrite && (
                <div className="flex shrink-0 gap-1">
                  <button type="button" className="btn-ghost btn-sm px-1.5" onClick={() => setEditing(s)} aria-label="编辑">
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button type="button" className="btn-ghost btn-sm px-1.5 text-red-600 hover:bg-red-50" onClick={() => remove(s)} aria-label="删除">
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
            <div className="mt-2.5 space-y-1.5">
              {s.rowRules.map((r, i) => (
                <p key={`r${i}`} className="flex items-start gap-1.5 text-[12px] text-slate-600">
                  <Filter className="mt-0.5 h-3.5 w-3.5 shrink-0 text-blue-500" />
                  <span>
                    <span className="text-slate-400">{dsName(r.datasourceId)} · </span>
                    <code className="font-mono">
                      {r.table}.{r.column}
                    </code>{" "}
                    {r.operator === "in" ? "∈" : r.operator === "not_in" ? "∉" : r.operator === "eq" ? "=" : "LIKE"} [
                    {r.values.length > 6 ? `${r.values.slice(0, 6).join(",")}… 共 ${r.values.length} 个` : r.values.join(",") || "全部"}]
                  </span>
                </p>
              ))}
              {s.columnRules.map((r, i) => (
                <p key={`c${i}`} className="flex items-start gap-1.5 text-[12px] text-slate-600">
                  <EyeOff className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
                  <span>
                    <span className="text-slate-400">{dsName(r.datasourceId)} · </span>
                    <code className="font-mono">
                      {r.table}.{r.column}
                    </code>{" "}
                    {r.action === "mask" ? "结果遮蔽" : "禁止访问"}
                  </span>
                </p>
              ))}
              {s.rowRules.length === 0 && s.columnRules.length === 0 && <p className="text-[12px] text-slate-400">未配置任何规则</p>}
            </div>
          </article>
        ))}
        {scopes.length === 0 && (
          <div className="card lg:col-span-2">
            <EmptyState icon={<Filter className="h-5 w-5" />} title="还没有数据范围" description="数据范围用于行级过滤（如只能看华东数据）与列级遮蔽（如手机号脱敏）。" />
          </div>
        )}
      </div>
      <ScopeModal
        open={creating || Boolean(editing)}
        scope={editing}
        datasources={datasources}
        onClose={() => {
          setCreating(false);
          setEditing(null);
        }}
        onSaved={() => {
          setCreating(false);
          setEditing(null);
          router.refresh();
        }}
      />
    </>
  );
}

function ScopeModal({
  open,
  scope,
  datasources,
  onClose,
  onSaved,
}: {
  open: boolean;
  scope: Scope | null;
  datasources: Datasource[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [form, setForm] = useState({ name: "", description: "", rowRules: [] as RowRule[], columnRules: [] as ColumnRule[] });
  const [saving, setSaving] = useState(false);
  const [colOptions, setColOptions] = useState<Record<number, string[]>>({});

  useEffect(() => {
    if (!open) return;
    setForm(scope ? { name: scope.name, description: scope.description, rowRules: scope.rowRules, columnRules: scope.columnRules } : { name: "", description: "", rowRules: [], columnRules: [] });
    setColOptions({});
  }, [open, scope]);

  async function loadCols(dsId: string, table: string, index: number, kind: "row" | "col") {
    if (!dsId || !table || table === "*") return;
    try {
      const list = await api<{ id: string; name: string }[]>(`/api/lookup?datasourceId=${dsId}&q=${encodeURIComponent(table)}`);
      const obj = list.find((x) => x.name === table);
      if (!obj) return;
      const cols = await api<{ name: string }[]>(`/api/lookup?objectId=${obj.id}`);
      setColOptions((prev) => ({ ...prev, [kind === "row" ? index : 1000 + index]: cols.map((c) => c.name) }));
    } catch {
      /* ignore */
    }
  }

  async function save() {
    setSaving(true);
    try {
      if (scope) await api("/api/admin/users", { method: "PATCH", body: JSON.stringify({ id: scope.id, action: "scope", ...form }) });
      else await api("/api/admin/users", { method: "POST", body: JSON.stringify({ action: "scope", ...form }) });
      toast.push({ kind: "success", title: scope ? "数据范围已更新" : "数据范围已创建" });
      onSaved();
    } catch (e) {
      toast.push({ kind: "error", title: "保存失败", description: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const dsOptions = datasources.map((d) => ({ value: d.id, label: d.name }));

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={scope ? `编辑数据范围 · ${scope.name}` : "新增数据范围"}
      description="行级规则会以 WHERE 条件注入到最终 SQL；列级规则作用于结果列。"
      footer={
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn-primary" onClick={save} disabled={saving || !form.name}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            保存
          </button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field label="名称" required>
          <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="华东区域数据" />
        </Field>
        <Field label="描述">
          <input className="input" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
        </Field>
      </div>

      {/* 行级 */}
      <div className="mt-4">
        <div className="mb-1.5 flex items-center justify-between">
          <p className="flex items-center gap-1.5 text-[12.5px] font-medium text-slate-700">
            <Filter className="h-3.5 w-3.5 text-blue-500" />
            行级过滤
          </p>
          <button
            type="button"
            className="text-[11.5px] text-brand-700 hover:underline"
            onClick={() => setForm({ ...form, rowRules: [...form.rowRules, { datasourceId: datasources[0]?.id ?? "", table: "*", column: "", operator: "in", values: [] }] })}
          >
            + 添加规则
          </button>
        </div>
        {form.rowRules.length === 0 && <p className="text-[11.5px] text-slate-400">未设置：不做行级限制</p>}
        <div className="space-y-2">
          {form.rowRules.map((r, i) => (
            <div key={i} className="grid grid-cols-2 gap-1.5 rounded-lg border border-slate-200 p-2 sm:grid-cols-12">
              <Select width="sm:col-span-3" value={r.datasourceId} onChange={(v) => setForm({ ...form, rowRules: form.rowRules.map((x, j) => (j === i ? { ...x, datasourceId: v } : x)) })} options={dsOptions} />
              <input
                className="input font-mono sm:col-span-3"
                placeholder="表名（* 表示全部）"
                value={r.table}
                onChange={(e) => setForm({ ...form, rowRules: form.rowRules.map((x, j) => (j === i ? { ...x, table: e.target.value } : x)) })}
                onBlur={(e) => void loadCols(r.datasourceId, e.target.value, i, "row")}
              />
              <div className="sm:col-span-2">
                {colOptions[i]?.length ? (
                  <Select width="w-full" value={r.column} onChange={(v) => setForm({ ...form, rowRules: form.rowRules.map((x, j) => (j === i ? { ...x, column: v } : x)) })} options={colOptions[i].map((c) => ({ value: c, label: c }))} placeholder="字段" />
                ) : (
                  <input className="input font-mono" placeholder="字段" value={r.column} onChange={(e) => setForm({ ...form, rowRules: form.rowRules.map((x, j) => (j === i ? { ...x, column: e.target.value } : x)) })} />
                )}
              </div>
              <Select
                width="sm:col-span-1"
                value={r.operator}
                onChange={(v) => setForm({ ...form, rowRules: form.rowRules.map((x, j) => (j === i ? { ...x, operator: v } : x)) })}
                options={[
                  { value: "in", label: "∈" },
                  { value: "not_in", label: "∉" },
                  { value: "eq", label: "=" },
                  { value: "like", label: "LIKE" },
                ]}
              />
              <input
                className="input font-mono sm:col-span-2"
                placeholder="值，逗号分隔（留空=不限）"
                value={r.values.join(",")}
                onChange={(e) => setForm({ ...form, rowRules: form.rowRules.map((x, j) => (j === i ? { ...x, values: e.target.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean) } : x)) })}
              />
              <button type="button" className="btn-ghost btn-sm px-1.5 text-red-600 sm:col-span-1" onClick={() => setForm({ ...form, rowRules: form.rowRules.filter((_, j) => j !== i) })} aria-label="删除规则">
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      </div>

      {/* 列级 */}
      <div className="mt-4">
        <div className="mb-1.5 flex items-center justify-between">
          <p className="flex items-center gap-1.5 text-[12.5px] font-medium text-slate-700">
            <EyeOff className="h-3.5 w-3.5 text-amber-500" />
            列级保护
          </p>
          <button
            type="button"
            className="text-[11.5px] text-brand-700 hover:underline"
            onClick={() => setForm({ ...form, columnRules: [...form.columnRules, { datasourceId: datasources[0]?.id ?? "", table: "*", column: "", action: "mask" }] })}
          >
            + 添加规则
          </button>
        </div>
        {form.columnRules.length === 0 && <p className="text-[11.5px] text-slate-400">未设置：不遮蔽任何列</p>}
        <div className="space-y-2">
          {form.columnRules.map((r, i) => (
            <div key={i} className="grid grid-cols-2 gap-1.5 rounded-lg border border-slate-200 p-2 sm:grid-cols-12">
              <Select width="sm:col-span-3" value={r.datasourceId} onChange={(v) => setForm({ ...form, columnRules: form.columnRules.map((x, j) => (j === i ? { ...x, datasourceId: v } : x)) })} options={dsOptions} />
              <input
                className="input font-mono sm:col-span-3"
                placeholder="表名（* 表示全部）"
                value={r.table}
                onChange={(e) => setForm({ ...form, columnRules: form.columnRules.map((x, j) => (j === i ? { ...x, table: e.target.value } : x)) })}
                onBlur={(e) => void loadCols(r.datasourceId, e.target.value, i, "col")}
              />
              <div className="sm:col-span-3">
                {colOptions[1000 + i]?.length ? (
                  <Select width="w-full" value={r.column} onChange={(v) => setForm({ ...form, columnRules: form.columnRules.map((x, j) => (j === i ? { ...x, column: v } : x)) })} options={colOptions[1000 + i].map((c) => ({ value: c, label: c }))} placeholder="字段" />
                ) : (
                  <input className="input font-mono" placeholder="字段" value={r.column} onChange={(e) => setForm({ ...form, columnRules: form.columnRules.map((x, j) => (j === i ? { ...x, column: e.target.value } : x)) })} />
                )}
              </div>
              <Select
                width="sm:col-span-2"
                value={r.action}
                onChange={(v) => setForm({ ...form, columnRules: form.columnRules.map((x, j) => (j === i ? { ...x, action: v } : x)) })}
                options={[
                  { value: "mask", label: "遮蔽" },
                  { value: "deny", label: "禁止" },
                ]}
              />
              <button type="button" className="btn-ghost btn-sm px-1.5 text-red-600 sm:col-span-1" onClick={() => setForm({ ...form, columnRules: form.columnRules.filter((_, j) => j !== i) })} aria-label="删除规则">
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}
