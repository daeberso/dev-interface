# Container image for when the app moves off a single computer.
# On your own computer, running it directly with `npm start` is simpler (see README).
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl gnupg \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g @salesforce/cli

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY web ./web
COPY tsconfig.json ./

ENV PORT=4100 HOST=0.0.0.0 DATA_DIR=/app/data SF_DISABLE_TELEMETRY=true
VOLUME ["/app/data", "/workspace"]
EXPOSE 4100
CMD ["npx", "tsx", "server/index.ts"]
