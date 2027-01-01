FROM node:24-slim
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/voice-core/package.json packages/voice-core/
COPY apps/control-api/package.json apps/control-api/
COPY apps/mcp-cli/package.json apps/mcp-cli/
RUN pnpm install --frozen-lockfile --filter @agentphone/control-api... --prod
COPY packages/voice-core/src packages/voice-core/src
COPY apps/control-api/src apps/control-api/src
COPY apps/control-api/public apps/control-api/public
WORKDIR /app/apps/control-api
USER node
CMD ["node", "src/main.ts"]
