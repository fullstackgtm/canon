# Use the official Node image through AWS's public mirror.
FROM public.ecr.aws/docker/library/node:22-bookworm-slim
ARG RELEASE_GIT_SHA
LABEL org.opencontainers.image.revision=$RELEASE_GIT_SHA
ENV GIT_SHA=$RELEASE_GIT_SHA
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && ./node_modules/.bin/claude --version && npm cache clean --force
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY docker-entrypoint.sh /usr/local/bin/record-service-entrypoint
# The service runs as the image's `node` user (uid 1000), which owns /data.
RUN chmod 755 /usr/local/bin/record-service-entrypoint && mkdir -p /data && chown node:node /data
ENV DATA_DIR=/data HOST=0.0.0.0
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# The entrypoint drops root to `node` when started as root; exec form so
# SIGTERM reaches node directly (graceful drain + CHECKPOINT).
ENTRYPOINT ["/usr/local/bin/record-service-entrypoint"]
CMD ["node", "--experimental-strip-types", "--no-warnings", "src/main.ts"]
