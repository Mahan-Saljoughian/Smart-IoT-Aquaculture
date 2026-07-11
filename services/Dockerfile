# Generic image for every Node.js microservice.
# Build context is ./services so both the shared `common` module and the
# target service are available. The compose file passes SERVICE=<name>.
FROM node:20-alpine

ARG SERVICE
ENV NODE_ENV=production

WORKDIR /app

# Shared library first (better layer caching)
COPY common ./common

# The specific service
COPY ${SERVICE} ./service

WORKDIR /app/service
# --install-links installs the local `file:../common` dependency as a real
# package (copying it in and hoisting ITS deps: amqplib, pg) instead of just
# symlinking it, so both the service's and common's requires resolve.
RUN npm install --omit=dev --install-links

CMD ["node", "index.js"]
