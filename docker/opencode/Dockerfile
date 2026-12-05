FROM node:22-alpine
WORKDIR /app
COPY server.mjs /app/server.mjs
EXPOSE 4096
HEALTHCHECK --interval=5s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:4096/health || exit 1
# Run as the image's unprivileged node user (audit L-17)
USER node
CMD ["node", "/app/server.mjs"]
