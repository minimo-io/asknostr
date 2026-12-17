FROM oven/bun:1-alpine

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
RUN bun install -g --trust @opencode/cli@2.5.1
# Install the Caveman skill for OpenCode (bunx is the npx equivalent in this image).
RUN apk add --no-cache git \
  && bunx --yes skills@1.11.0 install JuliusBrussee/caveman -g -a opencode --skill caveman -y --no-telemetry \
  && rm -rf /root/.bun/install/cache
ENV PATH="/root/.bun/bin:${PATH}"
# Activate the installed Caveman skill as always-on OpenCode instructions.
ENV OPENCODE_INSTRUCTIONS="/root/.agents/skills/caveman/SKILL.md"

COPY src ./src
COPY tsconfig.json ./

RUN mkdir -p /app/data

ENV DB_PATH=/app/data/asknostr.db

VOLUME ["/app/data"]

CMD ["bun", "run", "src/index.ts", "start"]
