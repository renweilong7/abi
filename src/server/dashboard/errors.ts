/** 图表定义/执行的可预期错误：API 映射 HTTP，Agent 工具映射 ToolError */
export type ChartErrorCode =
  | "invalid_definition"
  | "invalid_filter"
  | "not_found"
  | "forbidden"
  | "conflict"
  | "execution_failed"
  | "too_many_rows"
  | "busy";

export class ChartError extends Error {
  constructor(
    message: string,
    readonly code: ChartErrorCode = "invalid_definition",
    readonly hints: string[] = [],
  ) {
    super(message);
    this.name = "ChartError";
  }
}

/** ChartError → HTTP 状态码（API 路由统一用） */
export function chartErrorStatus(code: ChartErrorCode): number {
  switch (code) {
    case "not_found":
      return 404;
    case "forbidden":
      return 403;
    case "conflict":
      return 409;
    case "too_many_rows":
      return 422;
    case "busy":
      return 503;
    case "invalid_definition":
    case "invalid_filter":
    case "execution_failed":
    default:
      return 400;
  }
}
