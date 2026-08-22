# --- AuditPay / AuditPay server image -------------------------------------
# Single-stage: the browser bundle (public/js/*) is already built and
# committed to the repo by client/ (see client/vite.config.js), so we don't
# need Node+Vite in the image at all -- just the server's own deps.

FROM node:22-slim

WORKDIR /app

# Install prod deps first so this layer only rebuilds when package*.json
# actually change, not on every source edit.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# App source. public/ already contains the built client assets (public/js).
COPY src ./src
COPY public ./public
COPY scripts ./scripts

# SQLite lives here at runtime (see src/db.js) -- mounted as a volume in
# docker-compose.yml so data survives image rebuilds/redeploys.
RUN mkdir -p /app/data

# Run as the non-root "node" user baked into the base image instead of root.
RUN chown -R node:node /app
USER node

ENV NODE_ENV=production
EXPOSE 3000

# Node 22 has global fetch built in, so this needs no curl/wget in the image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
