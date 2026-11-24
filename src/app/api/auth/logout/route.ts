import { handle } from "@/server/http";
import { clearSessionCookie } from "@/server/auth";
import { NextResponse } from "next/server";

export async function POST() {
  return handle(async () => {
    await clearSessionCookie();
    return NextResponse.json({ ok: true });
  });
}
