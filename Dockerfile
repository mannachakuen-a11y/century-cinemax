FROM node:22-alpine
WORKDIR /app
COPY . .
RUN node build.js
ENV NODE_ENV=production PORT=8080 DB_PATH=/data/cinemax.db
VOLUME /data
EXPOSE 8080
CMD ["node","--no-warnings","server/index.js"]
