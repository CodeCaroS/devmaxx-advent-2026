FROM node:26-alpine AS base
WORKDIR /app
COPY package.json ./
COPY src src
COPY public public
USER node

FROM base AS test
COPY test test
CMD ["npm", "test"]

FROM base AS gpu
ENV HOST=0.0.0.0
HEALTHCHECK --interval=2s --timeout=2s --retries=15 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4000/status').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/gpu-main.ts"]

FROM base
ENV HOST=0.0.0.0
HEALTHCHECK --interval=2s --timeout=2s --retries=15 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/main.ts"]
