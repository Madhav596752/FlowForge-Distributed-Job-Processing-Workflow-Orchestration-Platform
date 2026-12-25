# syntax=docker/dockerfile:1

# ---- Stage 1: Install production dependencies only ----
FROM node:20-alpine AS deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY shared/package.json ./shared/
COPY api/package.json ./api/
COPY worker/package.json ./worker/
COPY scheduler/package.json ./scheduler/
COPY reaper/package.json ./reaper/
COPY web/package.json ./web/

RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# ---- Stage 2: Minimal non-root runtime image ----
FROM node:20-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production

# Copy production node_modules and workspace source (no devDependencies, no tests, no web source)
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node shared/package.json ./shared/
COPY --chown=node:node shared/src ./shared/src
COPY --chown=node:node api/package.json ./api/
COPY --chown=node:node api/src ./api/src
COPY --chown=node:node worker/package.json ./worker/
COPY --chown=node:node worker/src ./worker/src
COPY --chown=node:node scheduler/package.json ./scheduler/
COPY --chown=node:node scheduler/src ./scheduler/src
COPY --chown=node:node reaper/package.json ./reaper/
COPY --chown=node:node reaper/src ./reaper/src

USER node

EXPOSE 3100 9101 9102 9103

CMD ["node", "api/src/main.js"]
