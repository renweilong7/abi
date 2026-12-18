import { NextRequest, NextResponse } from "next/server";
import { ZodError } from "zod";
import { HttpError } from "@/server/auth";
import { GovernError } from "@/server/govern/audit-meta";
import { ChartError, chartErrorStatus } from "@/server/dashboard/errors";

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function ok<T>(data: T, init?: ResponseInit) {
  return NextResponse.json(data, init);
}

export function fail(status: number, message: string) {
  return NextResponse.json({ error: message }, { status });
}

/** 统一错误处理：Zod → 400 / HttpError 与 GovernError → 原状态码 / 其余 500 */
export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ZodError) {
      const first = e.issues[0];
      return fail(400, `${first?.path?.join(".") || ""} ${first?.message ?? "参数不合法"}`.trim());
    }
    if (e instanceof ApiError) return fail(e.status, e.message);
    if (e instanceof HttpError) return fail(e.status, e.message);
    /**
     * 治理写服务的业务错误自带 HTTP 语义（404 域不存在 / 403 无权限 / 409 状态冲突）。
     * 不在这里转成对应状态码的话，它们会落进最后的 500 分支 ——
     * 前端把「你没有权限」显示成「服务器内部错误」，用户完全不知道该怎么办。
     */
    if (e instanceof GovernError) return fail(e.status, e.message);
    if (e instanceof ChartError) {
      return NextResponse.json(
        { error: e.message, code: e.code, ...(e.hints.length ? { hints: e.hints } : {}) },
        { status: chartErrorStatus(e.code) },
      );
    }
    const msg = (e as Error).message ?? "服务器内部错误";
    console.error("[api]", e);
    // 常见数据源报错翻译
    if (/ECONNREFUSED|connect ETIMEDOUT|ENOTFOUND|getaddrinfo/i.test(msg)) {
      return fail(502, `无法连接到数据源：${msg}`);
    }
    return fail(500, msg);
  }
}

export async function json<T>(req: NextRequest): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}
