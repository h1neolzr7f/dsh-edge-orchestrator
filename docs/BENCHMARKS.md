# Reproducible Benchmarks (`dsh-edge-orchestrator`)

All numbers below are reproducible locally via `make bench` (or `node scripts/bench-cordis.mjs`) without external cloud dependencies.

## Cordis Plugin & TLS Control-Plane Baseline

- **Runtime**: `Node.js v24.23.0 (linux/x64)`
- **Transport**: Native Node `https` with ephemeral ECDSA P-256 self-signed CA (`127.0.0.1`)
- **Command**: `node scripts/bench-cordis.mjs`

### 1. Plan DAG Validation & Security Path Checks (`validatePlan`)

| DAG Size (tasks) | Iterations | Avg Latency | Throughput |
| --- | ---: | ---: | ---: |
| 10 nodes | 2,000 | 0.029 ms | 34,363 ops/s |
| 50 nodes | 500 | 0.233 ms | 4,288 ops/s |
| 200 nodes | 100 | 3.256 ms | 307 ops/s |

### 2. Native TLS Control-Plane & Artifact Integrity Transfer (`FleetClient`)

| Workload | Metric | Measured Result |
| --- | --- | --- |
| `GET /v1/devices` (100 serial TLS calls) | p50 / p95 / Throughput | **0.65 ms** / **1.08 ms** / **1,439 req/s** |
| 1 MiB chunked resumable upload (256 KiB chunks, SHA-256) | Effective Throughput | **54.6 MiB/s** |
| 1 MiB download + full-payload SHA-256 verification | Effective Throughput | **106.2 MiB/s** |

## Verification Commands

```bash
make test-plugin-unit   # Standalone Node.js unit & TLS/symlink security tests (no Go required)
make validate-protocol  # Validates schemas/protocol.schema.json (38 defs, 25 $refs) & 8 Cordis tools
make bench              # Re-runs all benchmarks above
make test-go            # Full Go workspace unit + E2E test suite (requires Go 1.22+)
```
