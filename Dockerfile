FROM oven/bun:1-alpine

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
RUN bun install -g --trust @opencode/cli@2.5.1
ENV PATH="/root/.bun/bin:${PATH}"

COPY src ./src
COPY prompts ./prompts
COPY tsconfig.json ./

RUN mkdir -p /app/data

ENV DB_PATH=/app/data/asknostr.db

VOLUME ["/app/data"]

CMD ["bun", "run", "src/index.ts", "start"]
