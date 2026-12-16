/**
 * 内置 RBAC 角色
 *
 * 只保留产品需要的四个标准角色。
 * 权限仍以 `validation.ts` 的 PERMISSIONS 为唯一来源，避免代码与角色权限清单漂移。
 */
import { ALL_PERMISSIONS, type Permission } from "./validation";

export type BuiltinRoleDef = {
  key: string;
  name: string;
  description: string;
  permissions: Permission[];
};

export const BUILTIN_ROLES: BuiltinRoleDef[] = [
  {
    key: "admin",
    name: "超级管理员",
    description: "拥有全部权限，含用户、权限与模型配置",
    permissions: [...ALL_PERMISSIONS],
  },
  {
    key: "analyst",
    name: "数据分析师",
    description: "治理资产维护 + 智能问数，可查看全量数据",
    permissions: [
      "catalog:read",
      "catalog:write",
      "source:read",
      "scan:run",
      "metric:read",
      "metric:write",
      "ask:use",
      "data:export",
      "audit:read",
    ],
  },
  {
    key: "biz_user",
    name: "业务用户",
    description: "面向业务人员的问数角色，受数据范围限制",
    permissions: ["catalog:read", "metric:read", "ask:use", "data:export"],
  },
  {
    key: "viewer",
    name: "只读访客",
    description: "仅浏览数据目录与指标口径",
    permissions: ["catalog:read", "metric:read"],
  },
];
