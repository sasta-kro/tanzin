FROM golang:1.27.4-alpine AS build
WORKDIR /src

ARG TANZIN_SERVICE_VERSION=dev

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath \
    -ldflags="-s -w -X main.serviceVersion=${TANZIN_SERVICE_VERSION}" \
    -o /out/tanzin-api ./cmd/api

FROM alpine:3.24
RUN addgroup -g 65532 -S tanzin && adduser -u 65532 -G tanzin -S -H -D tanzin
COPY --from=build /out/tanzin-api /usr/local/bin/tanzin-api
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["tanzin-api"]
