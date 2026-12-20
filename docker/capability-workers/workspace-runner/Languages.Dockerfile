# 基于已制备的通用镜像扩展工具链。按需选择 native 或 dotnet 阶段。
ARG BASE_IMAGE=pivot-workspace-dev:local
ARG DOTNET_IMAGE=mcr.microsoft.com/dotnet/sdk:8.0-bookworm-slim
ARG TOOLCHAIN_IMAGE=tools
ARG SDK_SOURCE=sdk
FROM ${BASE_IMAGE} AS tools
USER root
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get -o Acquire::Retries=3 update && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
    build-essential cmake golang-go cargo rustc openjdk-17-jdk-headless maven gradle junit4 \
    libmaven-compiler-plugin-java libmaven-resources-plugin-java libsurefire-java libicu72 \
    && go version && cargo --version && mvn --version && gradle --version
FROM ${TOOLCHAIN_IMAGE} AS native
USER root
COPY docker/capability-workers/workspace-runner/offline/ /opt/
COPY server/services/workspace-check-commands.js docker/capability-workers/workspace-runner/*.js /opt/check/
RUN --network=none chmod +x /opt/check/runner.js && node --check /opt/check/runner.js \
    && node -e "require('/opt/check/toolchains'); require('/opt/check/workspace-check-commands')" \
    && go version && cargo --version && cmake --version && mvn --version && gradle --version
USER 65532:65532

FROM ${DOTNET_IMAGE} AS sdk
WORKDIR /tmp/seed
COPY desktop/workspace-templates/App.csproj.txt ./App.csproj
RUN DOTNET_CLI_TELEMETRY_OPTOUT=1 dotnet restore App.csproj --packages /opt/nuget -p:NuGetAudit=false
FROM ${SDK_SOURCE} AS prepared-sdk
FROM native AS dotnet
USER root
COPY --from=prepared-sdk /usr/share/dotnet/ /usr/share/dotnet/
COPY --from=prepared-sdk /opt/nuget/ /opt/nuget/
RUN --network=none ln -s /usr/share/dotnet/dotnet /usr/bin/dotnet && dotnet --version
USER 65532:65532
