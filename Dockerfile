# ---------------------------
# 1. Base Stage
# ---------------------------
# Pinned by immutable OCI multi-architecture digest (SLSA Level 2 / SOC 2 CC8.1)
FROM node:22-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392 AS base

# Prisma requires OpenSSL to run its query engine
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*
# Pin pnpm version explicitly to avoid corepack update warnings
RUN npm install -g pnpm@10

# ---------------------------
# 2. Builder Stage
# ---------------------------
FROM base AS builder
WORKDIR /app

# Leverage layer caching by copying manifests first
COPY package.json pnpm-lock.yaml ./
COPY prisma ./prisma

# Install all dependencies required for the build
RUN pnpm install --frozen-lockfile

# Generate Prisma Client (writes binaries to node_modules/.prisma)
RUN pnpm exec prisma generate

# Copy source code and compile
COPY tsconfig*.json nest-cli.json ./
COPY src ./src
COPY scripts/build ./scripts/build
RUN pnpm build

# The Optimization: Eject devDependencies.
# Leaves only production dependencies and the generated Prisma Client.
RUN pnpm prune --prod

# ---------------------------
# 3. Runner Stage
# ---------------------------
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

# Switch to the non-root user
USER node

# Copy only the bundled code, template assets, and pruned node_modules securely
COPY --chown=node:node --from=builder /app/dist/bundle ./dist/bundle
COPY --chown=node:node --from=builder /app/dist/modules/notifications/templates ./dist/modules/notifications/templates
COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node package.json ./

EXPOSE 8080

# Start the bundled NestJS application
CMD ["node", "dist/bundle/main.mjs"]