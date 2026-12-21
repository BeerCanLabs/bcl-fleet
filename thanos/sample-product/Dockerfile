# Sample database-backed website for the cloud hosting Thanos creates (docs/thanos-environments.md section 4).
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.ts ./
ENV PORT=8080
EXPOSE 8080
USER node
CMD ["node", "server.ts"]
