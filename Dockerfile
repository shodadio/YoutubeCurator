FROM node:22-slim

# Quiet has no runtime dependencies, so there is nothing to install: copy the app and run it.
WORKDIR /app
COPY app/ ./

# The library is written to data/ beside the app, so the node user must own it. Mount a volume
# here (the compose file does) or the folder is part of the container and goes when it does.
RUN mkdir -p data && chown node:node data

USER node

# The server reads PORT (the platform sets it; 8080 here) and listens on HOST. The platform's
# proxy answers under the site's own name, which no build could know, so ALLOWED_HOSTS names
# every host: the check against a borrowed hostname belongs to the loopback run, not this one.
ENV PORT=8080 HOST=0.0.0.0 ALLOWED_HOSTS=*
EXPOSE 8080
CMD ["node", "server/index.js"]
