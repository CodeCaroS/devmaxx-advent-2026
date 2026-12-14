FROM node:26-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src src
COPY public public
COPY scripts scripts
USER node

# Tests for the transcoder run real ffmpeg, so this stage has it.
FROM base AS test
USER root
RUN apk add --no-cache ffmpeg
USER node
COPY test test
CMD ["npm", "test"]

FROM base AS worker
USER root
RUN apk add --no-cache ffmpeg && mkdir /tmp/video-work && chown node /tmp/video-work
USER node
ENV SCRATCH_DIR=/tmp/video-work
# Healthy while the process keeps touching its file (the event loop is alive).
HEALTHCHECK --interval=10s --timeout=3s --start-period=60s \
  CMD ["node", "-e", "process.exit(Date.now() - require('fs').statSync('/tmp/video-work/alive').mtimeMs < 60000 ? 0 : 1)"]
CMD ["node", "src/worker-main.ts"]

FROM base
ENV HOST=0.0.0.0
HEALTHCHECK --interval=5s --timeout=2s --start-period=60s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/main.ts"]
