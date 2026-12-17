/**
 * Agent 产物（沙箱生成的可下载文件）类型
 *
 * `TaskArtifact`（前端展示用）在 run-stream.ts 里定义；这里放落库与工具返回共用的形状。
 */

export type ArtifactMeta = {
  id: string;
  filename: string;
  mime: string;
  size: number;
  title: string;
  description: string;
  createdAt: number;
  updatedAt: number;
};

export type ArtifactRecord = ArtifactMeta & {
  userId: string;
  conversationId: string;
  turnId: string;
  sourcePath: string;
  content: Buffer;
};
