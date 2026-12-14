FROM node:26-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src src
COPY public public
COPY scripts scripts
COPY blocklist.txt ./
USER node

FROM base AS test
COPY test test
CMD ["npm", "test"]

FROM base
ENV HOST=0.0.0.0
# Healthy once the first index is built; nginx waits for that, so no visitor meets an empty replica.
HEALTHCHECK --interval=2s --timeout=2s --retries=30 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/main.ts"]
