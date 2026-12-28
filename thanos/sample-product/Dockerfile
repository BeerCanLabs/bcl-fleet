# Sample database-backed website for the cloud hosting Thanos creates (docs/thanos-environments.md section 4).
# Pinned by digest, like portal/Dockerfile. To take a newer base: docker buildx imagetools inspect node:22-slim
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.ts ./
ENV PORT=8080
EXPOSE 8080
USER node
CMD ["node", "server.ts"]
