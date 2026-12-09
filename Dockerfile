FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
# The embedding model downloads here on first use; keep it in a volume.
ENV HF_HOME=/data/hf
VOLUME ["/data"]
EXPOSE 7300
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["serve"]
