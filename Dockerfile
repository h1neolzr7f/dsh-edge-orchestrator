# syntax=docker/dockerfile:1

FROM golang:1.22-alpine AS builder
WORKDIR /src

RUN apk add --no-cache git ca-certificates

COPY go.work go.work.sum go.mod go.sum ./
COPY apps/coordinator/go.mod apps/coordinator/go.sum ./apps/coordinator/
COPY apps/edge-agent/go.mod apps/edge-agent/go.sum ./apps/edge-agent/
COPY apps/edge-cli/go.mod apps/edge-cli/go.sum ./apps/edge-cli/
COPY packages/artifact/go.mod packages/artifact/go.sum ./packages/artifact/
COPY packages/edge-link/go.mod packages/edge-link/go.sum ./packages/edge-link/
COPY packages/orchestrator/go.mod packages/orchestrator/go.sum ./packages/orchestrator/
COPY packages/protocol/go.mod packages/protocol/go.sum ./packages/protocol/

COPY apps ./apps
COPY packages ./packages

RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/coordinator ./apps/coordinator/cmd/coordinator \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/edge-agent ./apps/edge-agent/cmd/edge-agent \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/edge-cli ./apps/edge-cli/cmd/edge-cli

FROM alpine:3.20
RUN apk add --no-cache ca-certificates curl git \
 && addgroup -S dsh && adduser -S -G dsh dsh \
 && mkdir -p /var/lib/dsh /etc/dsh/certs /workspace \
 && chown -R dsh:dsh /var/lib/dsh /etc/dsh/certs /workspace

COPY --from=builder /out/coordinator /usr/local/bin/coordinator
COPY --from=builder /out/edge-agent /usr/local/bin/edge-agent
COPY --from=builder /out/edge-cli /usr/local/bin/edge-cli

USER dsh
WORKDIR /var/lib/dsh
EXPOSE 8740
ENTRYPOINT ["/usr/local/bin/coordinator"]
