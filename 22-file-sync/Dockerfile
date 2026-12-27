FROM node:26-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
RUN mkdir /data && chown node /data
COPY src src
USER node

FROM base AS test
COPY test test
COPY scripts scripts
CMD ["npm", "test"]

FROM base
ENV HOST=0.0.0.0
HEALTHCHECK --interval=2s --timeout=2s --retries=15 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/main.ts"]
