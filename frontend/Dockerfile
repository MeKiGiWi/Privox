FROM node:24-alpine AS build
WORKDIR /app
COPY frontend/package*.json frontend/
COPY contracts/package*.json contracts/
RUN npm ci --prefix contracts && npm ci --prefix frontend
COPY contracts/ contracts/
COPY frontend/ frontend/
RUN npm run generate --prefix contracts && npm run build --prefix frontend

FROM nginx:alpine
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/frontend/dist /usr/share/nginx/html
