# 只用于让 MCP 目录类服务启动 server、读取工具列表：容器里没有浏览器和登录态，
# 调用工具会返回“尚未登录”。实际使用请按 README 在本机运行。
FROM node:22-bookworm-slim AS build
# better-sqlite3 安装时 npm 会隐式执行 node-gyp rebuild（有预编译包时为空目标），需要构建工具
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# src/mcp/server.ts 运行时读取 ../../package.json 获取版本号
COPY package.json ./
COPY rails ./rails
# 状态库写在 $HOME/.pagerail（/home/node/.pagerail）
USER node
# stdio 传输：stdout 只输出 JSON-RPC，诊断信息走 stderr
ENTRYPOINT ["node", "dist/cli/index.js", "mcp", "--rails", "rails", "--headless"]
