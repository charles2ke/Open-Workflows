# Override with --build-arg NODE_IMAGE=... to pull the same image from a mirror.
ARG NODE_IMAGE=node:24-alpine
FROM ${NODE_IMAGE}

ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app
COPY --chown=root:root package.json server.js index.html styles.css app.js panels.js cron.js sandbox.js schema.js history.js templates.js automation.js integrations.js versions.js memory.js runner.js nl2flow.js ./
# For automation: a volume mounted here can be written by the node user.
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "require('http').get({ host: '127.0.0.1', port: process.env.PORT, path: '/readyz', timeout: 2000 }, r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"]
CMD ["node", "server.js"]
