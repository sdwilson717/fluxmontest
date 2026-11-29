FROM node:22-alpine

RUN apk add --no-cache python3 make g++

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY src ./src

ENV NODE_ENV=production
ENV POKETWO_DATA_DIR=/data/poketwo-data
ENV SQLITE_PATH=/data/db/fluxertwo.db

CMD ["node", "src/index.js"]