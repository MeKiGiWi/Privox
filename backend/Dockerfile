FROM golang:1.27.1-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -o /out/messenger .

FROM alpine:3.23
RUN adduser -D -u 10001 messenger && mkdir /data && chown messenger /data
COPY --from=build /out/messenger /usr/local/bin/messenger
USER messenger
EXPOSE 8080
ENTRYPOINT ["messenger"]
