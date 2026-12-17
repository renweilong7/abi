/**
 * Agent 产物落库
 *
 * 内容存平台库 `agent_artifacts.content`（bytea）。选它而不是本地文件/对象存储：
 *   - 现有部署只有 PostgreSQL，产物表和会话/轮次在同一个备份域；
 *   - 产物是用户对话的一部分，删会话时一起删，不会留下孤儿文件；
 *   - 单文件有大小上限（默认 25MB），更大的数据应该走 export_data。
 * 若未来需要图像/报表超过该上限，再把 content 换成对象存储 key 即可，
 * 上层（工具返回 / 下载接口 / UI）的契约不变。
 */
import { and, count, eq, sum } from "drizzle-orm";
import { db } from "@/server/db";
import { agentArtifacts } from "@/server/db/schema";
import { newId, nowSeconds } from "@/lib/utils";
import type { ArtifactMeta, ArtifactRecord } from "./types";

export type PublishArtifactParams = {
  userId: string;
  conversationId: string;
  turnId: string;
  /** 沙箱工作区里的相对路径：同一轮重复发布时按它覆盖 */
  sourcePath: string;
  filename: string;
  mime: string;
  content: Buffer;
  title?: string;
  description?: string;
};

function toMeta(row: typeof agentArtifacts.$inferSelect): ArtifactMeta {
  return {
    id: row.id,
    filename: row.filename,
    mime: row.mime,
    size: row.size,
    title: row.title,
    description: row.description,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function publishArtifact(params: PublishArtifactParams): Promise<ArtifactMeta> {
  const now = nowSeconds();
  const filename = params.filename;
  const title = (params.title ?? "").trim() || filename;
  const description = (params.description ?? "").trim();
  const [row] = await db
    .insert(agentArtifacts)
    .values({
      id: newId("art"),
      userId: params.userId,
      conversationId: params.conversationId,
      turnId: params.turnId,
      sourcePath: params.sourcePath,
      filename,
      mime: params.mime,
      size: params.content.byteLength,
      title: title.slice(0, 200),
      description: description.slice(0, 2000),
      content: params.content,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [agentArtifacts.turnId, agentArtifacts.sourcePath],
      set: {
        filename,
        mime: params.mime,
        size: params.content.byteLength,
        title: title.slice(0, 200),
        description: description.slice(0, 2000),
        content: params.content,
        updatedAt: now,
      },
    })
    .returning();
  return toMeta(row);
}

export async function getArtifact(id: string, userId: string): Promise<ArtifactRecord | null> {
  const [row] = await db
    .select()
    .from(agentArtifacts)
    .where(and(eq(agentArtifacts.id, id), eq(agentArtifacts.userId, userId)))
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    filename: row.filename,
    mime: row.mime,
    size: row.size,
    title: row.title,
    description: row.description,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    userId: row.userId,
    conversationId: row.conversationId,
    turnId: row.turnId,
    sourcePath: row.sourcePath,
    content: row.content,
  };
}

/** 一轮产物数量 / 总大小（防止模型无限发布文件把库撑爆） */
export async function artifactUsageForTurn(
  userId: string,
  turnId: string,
): Promise<{ count: number; totalBytes: number }> {
  const [row] = await db
    .select({ n: count(), total: sum(agentArtifacts.size) })
    .from(agentArtifacts)
    .where(and(eq(agentArtifacts.userId, userId), eq(agentArtifacts.turnId, turnId)));
  return { count: Number(row?.n ?? 0), totalBytes: Number(row?.total ?? 0) };
}

export async function deleteArtifactsForConversation(conversationId: string, userId: string): Promise<void> {
  await db
    .delete(agentArtifacts)
    .where(and(eq(agentArtifacts.conversationId, conversationId), eq(agentArtifacts.userId, userId)));
}
