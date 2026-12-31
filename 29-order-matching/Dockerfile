FROM node:26-alpine
WORKDIR /app
COPY package.json ./
COPY src src
RUN mkdir /data && chown node /data
USER node
ENV HOST=0.0.0.0 JOURNAL=/data/journal
HEALTHCHECK --interval=2s --timeout=2s --retries=15 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/main.ts"]
