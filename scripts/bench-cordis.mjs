#!/usr/bin/env node
/**
 * Reproducible local benchmark for DSH Edge Orchestrator:
 * 1. DAG plan validation throughput (10 / 50 / 200-node DAGs)
 * 2. Native TLS HTTPS Coordinator roundtrip latency (p50 / p95 / req/s)
 * 3. Chunked resumable 1 MiB artifact upload + SHA-256 verified download throughput
 */
import https from "node:https";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { FleetClient } from "../integrations/dsh-cordis-plugin/src/client.mjs";
import { validatePlan } from "../integrations/dsh-cordis-plugin/src/index.mjs";

function makeDag(n) {
  const tasks = [];
  for (let i = 0; i < n; i++) {
    const deps = i === 0 ? [] : [`t${i - 1}`];
    if (i >= 3 && i % 3 === 0) deps.push(`t${i - 3}`);
    tasks.push({
      task_id: `t${i}`,
      capability: { id: "shell.exec", version: "^1.0.0" },
      input: { step: i },
      depends_on: [...new Set(deps)],
    });
  }
  return { goal: `bench-${n}`, tasks };
}

function benchDag(n, iters) {
  const spec = makeDag(n);
  validatePlan(spec); // warmup
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) validatePlan(spec);
  const ms = performance.now() - t0;
  return { nodes: n, iterations: iters, avg_ms: +(ms / iters).toFixed(3), ops_per_sec: Math.round((iters / ms) * 1000) };
}

async function benchTls() {
  const dir = mkdtempSync(path.join(tmpdir(), "fleet-bench-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1",
    "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ], { stdio: "ignore" });

  const uploads = new Map();
  let stored = null;
  const server = https.createServer(
    { key: readFileSync(keyPath), cert: readFileSync(certPath) },
    async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, "https://localhost");
      const json = (obj) => {
        const b = Buffer.from(JSON.stringify(obj));
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": b.length });
        res.end(b);
      };
      if (u.pathname === "/v1/devices") return json([{ device_id: "w1", online: true, capabilities: [] }]);
      if (u.pathname === "/v1/artifacts/uploads") {
        const meta = JSON.parse(body.toString());
        uploads.set("u1", { buf: Buffer.alloc(meta.size_bytes), confirmed: 0 });
        return json({ upload_id: "u1", chunk_size: 262144, confirmed_offset: 0 });
      }
      if (u.pathname === "/v1/artifacts/uploads/u1") {
        const off = Number(u.searchParams.get("offset") || "0");
        const st = uploads.get("u1");
        body.copy(st.buf, off);
        st.confirmed = off + body.length;
        return json({ upload_id: "u1", confirmed_offset: st.confirmed });
      }
      if (u.pathname === "/v1/artifacts/uploads/u1/complete") {
        const st = uploads.get("u1");
        stored = st.buf;
        return json({
          artifact_id: "a1",
          size_bytes: st.buf.length,
          sha256: createHash("sha256").update(st.buf).digest("hex"),
        });
      }
      if (u.pathname === "/v1/artifacts/a1") {
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": stored.length });
        return res.end(stored);
      }
      res.writeHead(404).end();
    },
  );

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const client = new FleetClient({ url: `https://localhost:${port}`, token: "bench", ca: readFileSync(certPath) });

  try {
    // 1. Control-plane TLS roundtrip latency
    for (let i = 0; i < 10; i++) await client.devices();
    const lats = [];
    const t0 = performance.now();
    for (let i = 0; i < 100; i++) {
      const s = performance.now();
      await client.devices();
      lats.push(performance.now() - s);
    }
    const totalMs = performance.now() - t0;
    lats.sort((a, b) => a - b);

    // 2. 1 MiB chunked upload + SHA-256 verified download (10 rounds)
    const blob = randomBytes(1024 * 1024);
    const up0 = performance.now();
    let ref;
    for (let i = 0; i < 10; i++) {
      ref = await client.uploadArtifact({ name: "bench.bin", media_type: "application/octet-stream" }, blob);
    }
    const upSec = (performance.now() - up0) / 1000;

    const dn0 = performance.now();
    for (let i = 0; i < 10; i++) {
      await client.downloadArtifact(ref);
    }
    const dnSec = (performance.now() - dn0) / 1000;

    return {
      tls_devices_100: {
        p50_ms: +lats[50].toFixed(2),
        p95_ms: +lats[95].toFixed(2),
        req_per_sec: Math.round((100 / totalMs) * 1000),
      },
      artifact_1mib_chunked_upload_mib_s: +(10 / upSec).toFixed(1),
      artifact_1mib_sha256_download_mib_s: +(10 / dnSec).toFixed(1),
    };
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const results = {
  runtime: `Node.js ${process.version} (${process.platform}/${process.arch})`,
  dag_validation: [benchDag(10, 2000), benchDag(50, 500), benchDag(200, 100)],
  tls_transport: await benchTls(),
};
console.log(JSON.stringify(results, null, 2));
