## Multi-stage Dockerfile for AddiPi Printer Service
## Builder: install deps and compile TypeScript to CommonJS
FROM node:20-bullseye-slim AS builder
WORKDIR /usr/src/app

# Install build tools and deps
COPY package.json package-lock.json ./
RUN npm ci

# Copy source and compile TypeScript to CommonJS to avoid ESM/"type" issues
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

## Runner: smaller image with only production deps and compiled code
FROM node:20-slim AS runner
WORKDIR /usr/src/app
ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=256"

# Install only production dependencies
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy compiled output from builder
COPY --from=builder /usr/src/app/dist ./dist

EXPOSE 3050

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PRINTER_PORT || 3050) + '/printer/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
