# E2E test runner: Playwright + Chromium. Test-only image, never deployed.
# Built by app/inte/e2e/e2e.sh with app/inte/e2e as build context.
ARG RUNNER_BASE_IMAGE=node:24-bookworm-slim
FROM ${RUNNER_BASE_IMAGE}

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false
WORKDIR /e2e

COPY runner/package.json runner/package-lock.json ./
RUN npm ci --ignore-scripts \
 && npx playwright install --with-deps chromium \
 && rm -rf /root/.npm /var/lib/apt/lists/* /tmp/*

COPY playwright.config.mjs ./
COPY tests ./tests

CMD ["npx", "playwright", "test"]
