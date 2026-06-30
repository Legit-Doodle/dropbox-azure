FROM node:22-slim

WORKDIR /app

# Install production deps first (better layer caching).
COPY package*.json ./
RUN npm install --omit=dev

# App source.
COPY . .

ENV NODE_ENV=production
EXPOSE 3000

# server.js runs the HTTP API, the WebSocket sync service, and the Redis sync subscriber.
CMD ["node", "server.js"]
