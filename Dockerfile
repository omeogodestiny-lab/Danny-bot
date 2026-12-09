FROM node:20-bookworm
WORKDIR /app

# Baileys pulls a dependency from a Git repository during npm install.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git openssh-client ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && git --version

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .
ENV NODE_ENV=production
EXPOSE 3000
CMD ["npm", "start"]
