FROM node:26-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src src
USER node

FROM base AS test
COPY test test
CMD ["npm", "test"]

FROM base
ENV HOST=0.0.0.0
# API and fake provider answer /health on PORT. Workers have no port; compose replaces this check for them.
HEALTHCHECK --interval=2s --timeout=2s --retries=15 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT ?? 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/main.ts", "api"]
