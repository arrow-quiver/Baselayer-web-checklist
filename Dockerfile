FROM node:22-alpine
WORKDIR /app
COPY package.json server.js cli.js ./
COPY lib ./lib
COPY config ./config
COPY public ./public
RUN chmod -R a+rX /app && mkdir /data && chown node:node /data
# The process starts as root only to take ownership of a fresh /data mount,
# then switches itself to RUN_UID (the "node" user) before opening anything. See dropRoot in lib/util.js.
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data RUN_UID=1000 NODE_OPTIONS=--disable-warning=ExperimentalWarning
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "server.js"]
