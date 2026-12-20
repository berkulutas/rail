FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && mkdir data && chown node data
COPY *.js ./
COPY public ./public
USER node
ENV HOST=0.0.0.0
CMD ["node","server.js"]
