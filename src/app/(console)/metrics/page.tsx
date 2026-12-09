import { redirect } from "next/navigation";
import { can, getSessionUser } from "@/server/auth";
import { loadAllDefinitions, isExecutable, unavailableReason } from "@/server/govern/business-definitions";
import { loadFieldTags } from "@/server/govern/field-assets";
import { toDefinitionItem } from "@/components/govern/business-definition-ui";
import { MetricsPage } from "./metrics-client";

export const dynamic = "force-dynamic";

/**
 * 业务口径治理页（路由沿用 `/metrics`，导航名已改为「业务口径」）。
 *
 * 数据源是**独立的语义资产** `business_definitions`，不是派生字段
 * （docs/business-definitions-design.md §4 / §5）。旧实现这里读 `loadAllDerivedFields()`，
 * 把「指标 = kind=derived 的字段」当成口径；那套模型已下线。
 *
 * 服务端只做三件事：
 *   ① 取全部口径（含停用 / 废弃）——治理页必须看得见停用的东西，否则没法重新启用；
 *   ② 把每条口径的输入绑定解析结果 + 可执行性（`isExecutable` / `unavailableReason`）一并算好，
 *      客户端只负责展示与编辑，不重复实现判定逻辑；
 *   ③ 把标签词表带过去，编辑弹窗里的标签多选直接用，不再单独发一次请求。
 *
 * 权限：读沿用 `metric:read`（口径是它的语义继任者），写 `metric:write`。
 */
export default async function Page() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!can(user, "metric:read")) redirect("/");

  const [defs, tags] = await Promise.all([loadAllDefinitions(), loadFieldTags()]);

  /** 每条口径顺带算出「能否作为可执行依据」与原因，前端不再重复判定 */
  const items = defs.map((d) => toDefinitionItem(d, isExecutable(d), unavailableReason(d)));

  return <MetricsPage items={items} tagOptions={tags.map((t) => ({ key: t.key, name: t.name }))} canWrite={can(user, "metric:write")} />;
}
