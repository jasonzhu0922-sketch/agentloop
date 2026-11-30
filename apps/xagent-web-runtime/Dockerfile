ARG NODE_IMAGE=node:26.10.0-bookworm-slim
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/agentloop/package.json ./packages/agentloop/package.json
COPY packages/agentloop/scripts/transfer-runtime-state.mjs ./packages/agentloop/scripts/transfer-runtime-state.mjs
COPY apps/xagent-web-runtime/package.json ./apps/xagent-web-runtime/package.json
RUN npm ci --workspace @zhujun/agentloop --workspace xagent-web-runtime --no-audit --no-fund
COPY packages/agentloop ./packages/agentloop
COPY apps/xagent-web-runtime ./apps/xagent-web-runtime
RUN npm run build:kernel && npm run build --workspace xagent-web-runtime
RUN npm prune --omit=dev --workspace @zhujun/agentloop --workspace xagent-web-runtime --no-audit --no-fund

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production XAGENT_RUNTIME_WORKDIR=/tmp/agentloop-runtime
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/agentloop/package.json ./packages/agentloop/package.json
COPY --from=build /app/packages/agentloop/dist ./packages/agentloop/dist
COPY --from=build /app/apps/xagent-web-runtime/package.json ./apps/xagent-web-runtime/package.json
COPY --from=build /app/apps/xagent-web-runtime/src ./apps/xagent-web-runtime/src
USER node
CMD ["node", "apps/xagent-web-runtime/src/main.ts"]
