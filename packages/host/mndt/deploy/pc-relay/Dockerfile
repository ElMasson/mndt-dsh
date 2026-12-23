# The relay of the members' PCs (server.mjs): no state, no volume, no key of the space.
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY server.mjs ./
USER node
CMD ["node", "/app/server.mjs"]
