FROM oven/bun:1.4.4-debian
LABEL kurumi.dev/role=connector-image
WORKDIR /opt/connector
COPY package.json bun.lock ./
# ferrosearch の native は optionalDependencies の別 package で入るので、install script は要らない
RUN bun install --frozen-lockfile --ignore-scripts
COPY runner.ts codemode.ts mcp.ts ./
