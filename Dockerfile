FROM rclone/rclone:1.76.1 AS rclone

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 CONFIG_DIR=/config NAS_DIR=/nas
COPY --from=rclone /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY package.json ./
COPY src ./src
COPY public ./public
VOLUME /config
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1
# The server starts as root to fix /config ownership, then changes to PUID:PGID.
CMD ["node", "src/server.js"]
