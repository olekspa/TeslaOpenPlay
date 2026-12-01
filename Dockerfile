FROM node:24-trixie-slim AS build
WORKDIR /build/openplay
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.js ./
COPY src/ ./src/
RUN npm run build

FROM node:24-trixie-slim
WORKDIR /opt/openplay
COPY requirements-youtube.txt ./
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/openplay/venv \
    && /opt/openplay/venv/bin/python -m pip install --no-cache-dir -r requirements-youtube.txt
COPY server.mjs youtube.mjs extractor-command.mjs jellyfin-hls.mjs LICENSE ./
COPY --from=build /build/openplay/dist ./dist
ENV HOST=0.0.0.0 PORT=8787 YTDLP_PYTHON=/opt/openplay/venv/bin/python PYTHONDONTWRITEBYTECODE=1
USER node
EXPOSE 8787
CMD ["node", "server.mjs"]
