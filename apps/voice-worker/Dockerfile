FROM node:24-slim
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/voice-core/package.json packages/voice-core/
COPY apps/control-api/package.json apps/control-api/
COPY apps/voice-worker/package.json apps/voice-worker/
COPY apps/mcp-cli/package.json apps/mcp-cli/
RUN pnpm install --frozen-lockfile --filter @agentphone/voice-worker... --prod
COPY packages/voice-core/src packages/voice-core/src
COPY apps/voice-worker/src apps/voice-worker/src
WORKDIR /app/apps/voice-worker
USER node
CMD ["node", "src/main.ts", "start"]
