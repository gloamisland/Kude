FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json LICENSE ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit \
    && npm cache clean --force \
    && mkdir -p /data && chown node:node /data
COPY --chown=node:node relay/server.mjs relay/directory.mjs relay/resources.mjs relay/backup.mjs relay/operations.mjs relay/operations.html ./relay/
USER node
ENV RELAY_HOST=127.0.0.1 RELAY_PORT=4860 RELAY_DB=/data/directory.sqlite
EXPOSE 4860
HEALTHCHECK --interval=20s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.RELAY_PORT+'/readyz').then(r=>{if(!r.ok)process.exit(1)})"
CMD ["node", "relay/server.mjs"]
