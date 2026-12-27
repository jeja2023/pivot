ARG BASE_IMAGE=node:22.23.4-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d
FROM ${BASE_IMAGE}

WORKDIR /runner
COPY docker/capability-workers/code-runner/runner.js /runner/runner.js
USER node
ENTRYPOINT []
CMD ["node", "/runner/runner.js"]
