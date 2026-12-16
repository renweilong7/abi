# ABI 应用镜像
#
# 平台元数据库与结果工作区都在外部 PostgreSQL（Docker Compose 会起一个 postgres 服务，
# 里面是两个独立的 database：abi / mcp_workspace）。容器自身不需要本地数据库。
#
# 构建分两段：builder 里装全量依赖并 next build；运行镜像只拿 Next standalone 产物
# 以及维护脚本（管理员创建 / 清库重建 / workspace 初始化）真正需要的少量依赖，避免把整套
# devDependencies 放进镜像。

FROM node:22-bookworm-slim AS builder

ENV NEXT_TELEMETRY_DISABLED=1 \
    ABI_BUILD_STANDALONE=1
WORKDIR /app

# 先装依赖再拷源码，利用 Docker 层缓存
COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build


FROM node:22-bookworm-slim AS runner

# Next standalone 的 server.js 用 HOSTNAME 决定监听地址；容器默认 HOSTNAME 是容器 ID
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app

# Next standalone 的 server.js + 精简后的 server node_modules
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public

# 维护脚本用 tsx 直接跑 TypeScript（src 通过 tsconfig 的 @/ 路径别名加载）。
# 这些包被 Next 打包进 server 产物，不在 standalone 的 node_modules 里，需要单独带回。
COPY --from=builder --chown=node:node /app/src ./src
COPY --from=builder --chown=node:node /app/tsconfig.json ./tsconfig.json
COPY --from=builder --chown=node:node /app/scripts/create-admin.ts ./scripts/create-admin.ts
COPY --from=builder --chown=node:node /app/scripts/reset.ts ./scripts/reset.ts
COPY --from=builder --chown=node:node /app/scripts/setup-workspace.ts ./scripts/setup-workspace.ts
COPY --from=builder --chown=node:node /app/node_modules/zod ./node_modules/zod
COPY --from=builder --chown=node:node /app/node_modules/drizzle-orm ./node_modules/drizzle-orm
COPY --from=builder --chown=node:node /app/node_modules/tsx ./node_modules/tsx
COPY --from=builder --chown=node:node /app/node_modules/esbuild ./node_modules/esbuild
COPY --from=builder --chown=node:node /app/node_modules/@esbuild ./node_modules/@esbuild
COPY --from=builder --chown=node:node /app/node_modules/pg-query-stream ./node_modules/pg-query-stream
COPY --from=builder --chown=node:node /app/node_modules/pg-cursor ./node_modules/pg-cursor

RUN mkdir -p /app/node_modules/.bin /app/data \
    && ln -s ../tsx/dist/cli.mjs /app/node_modules/.bin/tsx

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3000/login').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
