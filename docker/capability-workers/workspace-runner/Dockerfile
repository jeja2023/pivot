# 只在制备环境下载工具。内网导入完成镜像，运行时禁止拉取和联网。
ARG NODE_IMAGE=node:22.23.4-bookworm-slim
FROM ${NODE_IMAGE} AS base
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates chromium fonts-noto-cjk git postgresql-15 python3-pip python3-pytest \
    && rm -rf /var/lib/apt/lists/* /var/lib/postgresql/15/main \
    && useradd -M -u 65532 -d /tmp -s /usr/sbin/nologin pivot-check

FROM base AS dependencies
WORKDIR /opt/check
COPY package-lock.json /tmp/pivot-lock.json
# 仅提取仓库锁定的浏览器测试工具及其依赖，保留完整性校验。
RUN node -e "const packages = require('/tmp/pivot-lock.json').packages; \
    const deps = { '@playwright/test': packages['node_modules/@playwright/test'].version }; \
    const files = { '': { dependencies: deps } }; \
    for (const name of ['@playwright/test', 'playwright', 'playwright-core']) { \
        const key = 'node_modules/' + name; files[key] = packages[key]; } \
    require('fs').writeFileSync('package.json', JSON.stringify(files[''])); \
    require('fs').writeFileSync('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: files }));" \
    && npm ci --ignore-scripts --no-fund --no-audit --cache=/opt/npm \
    && node -e "require('@playwright/test')" && rm -rf /opt/npm/_logs

FROM base
ENV PATH="/usr/lib/postgresql/15/bin:${PATH}" HOME=/tmp NODE_ENV=test
COPY --from=dependencies /opt/ /opt/
COPY docker/capability-workers/workspace-runner/offline/ /opt/
COPY server/services/workspace-check-commands.js docker/capability-workers/workspace-runner/*.js /opt/check/
RUN chmod +x /opt/check/runner.js && ln -s /opt/check/runner.js /usr/local/bin/pivot-workspace-runner
USER 65532:65532
WORKDIR /workspace
RUN node --check /opt/check/runner.js && chromium --version && initdb --version && python3 -m pytest --version
ENTRYPOINT []
CMD ["pivot-workspace-runner"]
