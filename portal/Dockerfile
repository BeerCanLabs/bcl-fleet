# The Product Portal image, run by the Agent Factory as an add-on service at /fleet
# (docs/portal-sign-in.md, "The Portal as a factory add-on service"; map demos d4 and d5).
# Build from the repo root: docker build -f portal/Dockerfile -t bcl-fleet-portal .
# The portal imports fleet code from the rest of the repo (access/, harness/, fleet/, installer/, thanos/, packages/, skills/,
# process/, modules/), so the build context is the repo root. portal/Dockerfile.dockerignore keeps tests, docs,
# git history, local data and secret files out of the image.
# No secrets, keys or company names are in the image: the factory supplies everything at run time.

# The base image is pinned by digest (the multi-architecture index of node:22-alpine). To take a newer base, read the
# new digest (`docker buildx imagetools inspect node:22-alpine`) and change both FROM lines.
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS deps
WORKDIR /app/portal
COPY portal/package.json portal/package-lock.json ./
# Without the optional packages: PDF.js needs one only to draw pictures, and the portal reads text. Its source maps are left out too.
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund && npm cache clean --force \
  && find node_modules/pdfjs-dist -name '*.map' -delete

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
ENV NODE_ENV=production \
    PORTAL_PORT=8080 \
    ADDON_DATA_DIR=/data \
    NPM_CONFIG_UPDATE_NOTIFIER=false
# The portal never runs npm, whose own packages often have known flaws, so the image does not hold it.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
# The intent map skill, which draws the map pages, needs Python and nothing else (docs/archie-intent-map.md, section 11).
RUN apk add --no-cache python3
WORKDIR /app
# Source is owned by root and read-only to the portal user; the portal writes only to ADDON_DATA_DIR and /tmp.
COPY . .
COPY --from=deps /app/portal/node_modules /app/portal/node_modules
RUN mkdir -p /data && chown node:node /data && chmod 0750 /data
# Stops a build whose image could not draw a map.
RUN python3 -I -B portal/src/maps/draw-map.py skills/intent-map < skills/intent-map/examples/webhook-delivery.json | grep -q epic-map-svg
# The same for a PRD sent as a file: reads a small Word, PowerPoint and PDF file as the portal does.
RUN node portal/scripts/check-prd-files.ts
USER node
VOLUME ["/data"]
EXPOSE 8080
# The image's own small wget, not a second node process every 30 seconds. A proxy setting does not apply to it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD b="${PORTAL_BASE_PATH:-$ADDON_BASE_PATH}"; exec wget -q -Y off -T 4 -O /dev/null "http://127.0.0.1:${PORTAL_PORT:-8080}${b%/}/healthz"
CMD ["node", "portal/src/server.ts"]
