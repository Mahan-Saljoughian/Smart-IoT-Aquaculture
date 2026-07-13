FROM node:20-alpine

ARG SERVICE
ENV NODE_ENV=production

WORKDIR /app

COPY common ./common

COPY ${SERVICE} ./service

WORKDIR /app/service

RUN npm install --omit=dev --install-links

CMD ["node", "index.js"]
