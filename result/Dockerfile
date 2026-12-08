FROM node:24-bookworm-slim AS base
WORKDIR /app
COPY package*.json ./

FROM base AS test
RUN npm ci
COPY . .
CMD ["npm", "test"]

FROM base AS final
ENV NODE_ENV=production PORT=8080
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node . .
USER node
EXPOSE 8080
CMD ["node", "server.js"]
