# Use the official Node image through AWS's public mirror.
FROM public.ecr.aws/docker/library/node:22-alpine AS base

FROM base AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG NEXT_PUBLIC_CONVEX_URL
ARG NEXT_PUBLIC_SITE_URL
ARG NEXT_PUBLIC_CONVEX_SITE_URL
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
ARG NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in
ARG NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up
ARG NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY
# canon_module authoring_guide and starter read the module contract at run time (next.config.ts).
RUN ./node_modules/.bin/next build && test -s .next/standalone/docs/modules.md && test -s .next/standalone/.next/server/app/cli/canon.mjs.body

FROM base AS runner
ARG RELEASE_GIT_SHA
LABEL org.opencontainers.image.revision=$RELEASE_GIT_SHA
WORKDIR /app
ENV NODE_ENV=production
ENV RELEASE_GIT_SHA=$RELEASE_GIT_SHA
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 nextjs
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
USER nextjs
EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
CMD ["node", "server.js"]
