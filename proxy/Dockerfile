FROM node:22-slim
WORKDIR /app
COPY package.json server.mjs core.mjs ./
ENV NODE_ENV=production
USER node
CMD ["node", "server.mjs"]
