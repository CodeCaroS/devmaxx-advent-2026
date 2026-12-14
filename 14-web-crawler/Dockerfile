FROM node:26-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src src
COPY fake-web fake-web
COPY scripts scripts
# The shared volume for page bodies; created here so the node user may write to it.
RUN mkdir -p /data/bodies && chown -R node /data
USER node

FROM base AS test
COPY test test
CMD ["npm", "test"]

FROM base
ENV HOST=0.0.0.0
CMD ["node", "src/worker-main.ts"]
