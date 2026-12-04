import Link from "next/link";
import type { Column, TableNode } from "../types";

/* ------------------------------------------------------------------ 面包屑 */

export function Crumb({ datasource, table, column }: { datasource: { id: string; name: string }; table: TableNode; column?: Column }) {
  return (
    <p className="mb-1 flex items-center gap-1 text-[12px] text-slate-400">
      <Link href={`/sources/${datasource.id}`} className="hover:text-brand-700">
        {datasource.name}
      </Link>
      <span>/</span>
      <span>
        {table.schema}.{table.name}
      </span>
      <span>/</span>
      <span>{column ? "字段" : "表"}</span>
    </p>
  );
}

