FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY relay-server.js ./
EXPOSE 47895
ENV PORT=47895
CMD ["node", "relay-server.js"]
