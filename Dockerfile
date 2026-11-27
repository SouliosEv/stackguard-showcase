# StackGuard admin app — pnpm monorepo (root app + core workspace package).
# Debian slim (not alpine) for hassle-free Prisma engines.
FROM node:22-slim

# openssl + ca-certificates are needed by Prisma at generate/runtime.
RUN apt-get update -y && apt-get install -y openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production

# pnpm pinned to match the v9 lockfile.
RUN npm install -g pnpm@10

# Copy the whole workspace so pnpm can resolve `core` (the admin app imports
# @stackguard/core) and the lockfile is honored.
COPY . .

# Install ALL deps (incl. dev) — the build needs typescript/vite/react-router.
RUN pnpm install --frozen-lockfile --prod=false

# Generate the Prisma client at build time (only needs the schema, not the DB)
# so container boot is fast — boot then only applies migrations.
RUN pnpm exec prisma generate

# Build the engine first (tsc -> core/dist), then the admin app.
RUN pnpm --filter @stackguard/core run build
RUN pnpm run build

EXPOSE 3000

# At boot: generate the Prisma client, apply migrations to Postgres, then serve.
CMD ["sh", "-c", "pnpm run setup && pnpm run start"]
