FROM node:20-alpine
WORKDIR /app
COPY index.html server.js ./
EXPOSE 3102
CMD ["node", "server.js"]
