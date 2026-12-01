import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { FleetClient, FleetError } from "../src/client.mjs";
import { validatePlan, createTools, apply, toolDefinitions } from "../src/index.mjs";

function makeTempTls() {
  const dir = mkdtempSync(path.join(tmpdir(), "fleet-unit-tls-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1",
    "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ], { stdio: "ignore" });
  return { dir, key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

function makeBaseTask(task_id, overrides = {}) {
  return {
    task_id,
    capability: { id: "shell.exec", version: "^1.0.0" },
    input: { cmd: "echo ok" },
    depends_on: [],
    ...overrides,
  };
}

test("validatePlan: accepts valid DAG and derives deterministic plan_id from idempotency_key", () => {
  const p1 = validatePlan({
    goal: "Parallel build & verify",
    idempotency_key: "release-42",
    tasks: [
      makeBaseTask("build", {
        output_artifacts: [{ name: "bin", media_type: "application/octet-stream", path: "out/app" }],
      }),
      makeBaseTask("test", {
        depends_on: ["build"],
        input_artifact_bindings: [{ from_task_id: "build", name: "bin", mount_path: "in/app" }],
      }),
    ],
  });
  const p2 = validatePlan({
    goal: "Parallel build & verify",
    idempotency_key: "release-42",
    tasks: [makeBaseTask("build")],
  });
  assert.equal(p1.plan_id, p2.plan_id);
  assert.match(p1.plan_id, /^plan_[a-f0-9]{64}$/);
  assert.equal(p1.concurrency_limit, 2);
});

test("validatePlan: rejects cycles, missing deps, duplicate deps, and non-ancestor artifact bindings", () => {
  assert.throws(
    () => validatePlan({
      goal: "cycle",
      tasks: [
        makeBaseTask("a", { depends_on: ["b"] }),
        makeBaseTask("b", { depends_on: ["a"] }),
      ],
    }),
    /dependency cycle/,
  );

  assert.throws(
    () => validatePlan({
      goal: "missing",
      tasks: [makeBaseTask("a", { depends_on: ["ghost"] })],
    }),
    /missing dependency/,
  );

  assert.throws(
    () => validatePlan({
      goal: "dup",
      tasks: [
        makeBaseTask("a"),
        makeBaseTask("b", { depends_on: ["a", "a"] }),
      ],
    }),
    /duplicate dependency/,
  );

  assert.throws(
    () => validatePlan({
      goal: "non-ancestor",
      tasks: [
        makeBaseTask("a"),
        makeBaseTask("b", {
          input_artifact_bindings: [{ from_task_id: "a", name: "x", mount_path: "in/x" }],
        }),
      ],
    }),
    /invalid artifact binding/,
  );
});

test("validatePlan: rejects path traversal in artifact paths and invalid workspace_context", () => {
  for (const badPath of ["../escape", "/abs/path", "a\\b", "c:drive", "a/\0/b", "a/./b"]) {
    assert.throws(
      () => validatePlan({
        goal: "bad path",
        tasks: [makeBaseTask("t1", {
          output_artifacts: [{ name: "out", media_type: "text/plain", path: badPath }],
        })],
      }),
      /invalid artifact output path/,
      `expected rejection for ${JSON.stringify(badPath)}`,
    );
  }

  assert.throws(
    () => validatePlan({
      goal: "bad workspace",
      tasks: [makeBaseTask("t1", {
        workspace_context: {
          expected_git_head: "not-a-sha",
          policy: "require_clean_or_match",
          root_dir: "project",
        },
      })],
    }),
    /invalid workspace_context/,
  );
});

test("FleetClient: refuses non-HTTPS URLs and embedded credentials", () => {
  assert.throws(() => new FleetClient({ url: "http://localhost:8740", token: "t" }), /HTTPS/);
  assert.throws(() => new FleetClient({ url: "https://user:pass@localhost:8740", token: "t" }), /HTTPS/);
  assert.throws(() => new FleetClient({ url: "https://localhost:8740?q=1", token: "t" }), /HTTPS/);
});

test("FleetClient & Cordis tools: full TLS roundtrip, chunked upload/download integrity, pagination, and symlink guard", async () => {
  const tls = makeTempTls();
  const workDir = mkdtempSync(path.join(tmpdir(), "fleet-unit-ws-"));
  const uploads = new Map();
  const artifacts = new Map();
  let lastAuth = "";

  const server = https.createServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    lastAuth = req.headers.authorization || "";
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks);
    const u = new URL(req.url, "https://localhost");

    const json = (status, obj) => {
      const buf = Buffer.from(JSON.stringify(obj));
      res.writeHead(status, { "Content-Type": "application/json", "Content-Length": buf.length });
      res.end(buf);
    };

    if (req.method === "GET" && u.pathname === "/v1/devices") {
      return json(200, [
        {
          device_id: "win-1",
          online: true,
          capabilities: [{ id: "shell.exec", version: "1.0.0", max_concurrency: 2 }],
        },
      ]);
    }
    if (req.method === "GET" && u.pathname === "/v1/plans/slow") {
      return setTimeout(() => json(200, { status: "running", tasks: [] }), 250);
    }
    if (req.method === "GET" && u.pathname === "/v1/plans/plan-1") {
      return json(200, {
        plan_id: "plan-1",
        status: "succeeded",
        snapshot_coord_seq: 4,
        tasks: [
          {
            task: makeBaseTask("t1"),
            status: "succeeded",
            artifacts: [...artifacts.values()].map(({ data, ...meta }) => meta),
          },
        ],
      });
    }
    if (req.method === "GET" && u.pathname === "/v1/events") {
      const after = Number(u.searchParams.get("after_coord_seq") || "0");
      if (after === 0) {
        return json(200, {
          high_watermark: 2,
          next_coord_seq: 1,
          has_more: true,
          events: [{ plan_id: "plan-1", task_id: "t1", type: "task.log", payload: { text: "A".repeat(12000) } }],
        });
      }
      return json(200, {
        high_watermark: 2,
        next_coord_seq: 2,
        has_more: false,
        events: [{ plan_id: "plan-1", task_id: "t1", type: "task.log", payload: { text: "B".repeat(12000) } }],
      });
    }
    if (req.method === "POST" && u.pathname === "/v1/artifacts/uploads") {
      const meta = JSON.parse(rawBody.toString());
      uploads.set("up-1", { meta, buf: Buffer.alloc(meta.size_bytes), confirmed: 0 });
      return json(200, { upload_id: "up-1", chunk_size: 4096, confirmed_offset: 0 });
    }
    if (req.method === "PATCH" && u.pathname === "/v1/artifacts/uploads/up-1") {
      const offset = Number(u.searchParams.get("offset") || "0");
      const st = uploads.get("up-1");
      rawBody.copy(st.buf, offset);
      st.confirmed = offset + rawBody.length;
      return json(200, { upload_id: "up-1", confirmed_offset: st.confirmed });
    }
    if (req.method === "POST" && u.pathname === "/v1/artifacts/uploads/up-1/complete") {
      const st = uploads.get("up-1");
      const ref = {
        artifact_id: "art-1",
        name: st.meta.name,
        media_type: st.meta.media_type,
        size_bytes: st.buf.length,
        sha256: createHash("sha256").update(st.buf).digest("hex"),
      };
      artifacts.set(ref.artifact_id, { ...ref, data: st.buf });
      return json(200, ref);
    }
    if (req.method === "GET" && u.pathname === "/v1/artifacts/art-1") {
      const entry = artifacts.get("art-1");
      res.writeHead(200, { "Content-Type": entry.media_type, "Content-Length": entry.data.length });
      return res.end(entry.data);
    }
    if (req.method === "GET" && u.pathname === "/v1/artifacts/tampered") {
      const bad = Buffer.from("corrupted-bytes");
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": bad.length });
      return res.end(bad);
    }
    return json(404, { code: "NOT_FOUND", message: "route missing" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `https://localhost:${port}`;

  try {
    const client = new FleetClient({ url: baseUrl, token: "test-token", ca: tls.cert, timeoutMs: 2000 });

    // 1. Auth + devices
    const devices = await client.devices();
    assert.equal(lastAuth, "Bearer test-token");
    assert.equal(devices.length, 1);

    // 2. Structured FleetError mapping
    await assert.rejects(
      () => client.request("GET", "/v1/missing"),
      (err) => err instanceof FleetError && err.code === "NOT_FOUND" && err.status === 404,
    );

    // 3. Timeout enforcement
    await assert.rejects(
      () => client.plan("slow", { timeoutMs: 40 }),
      (err) => err instanceof FleetError && err.code === "TIMEOUT",
    );

    // 4. Chunked resumable artifact upload + SHA-256 verified download
    const payload = Buffer.from("hello-fleet-".repeat(1000)); // 12 KiB -> 3 chunks
    const ref = await client.uploadArtifact({ name: "report.txt", media_type: "text/plain" }, payload);
    assert.equal(ref.size_bytes, payload.length);
    const downloaded = await client.downloadArtifact(ref);
    assert.deepEqual(downloaded, payload);

    // 5. Integrity mismatch detection
    await assert.rejects(
      () => client.downloadArtifact({
        artifact_id: "tampered",
        size_bytes: 15,
        sha256: "0".repeat(64),
      }),
      /artifact integrity mismatch/,
    );

    // 6. Cordis plugin registration, 8 tools, log truncation & symlink containment
    const registered = new Map();
    const dispose = apply(
      {
        tools: {
          register(def) {
            registered.set(def.name, def);
            return () => registered.delete(def.name);
          },
        },
      },
      { url: baseUrl, token: "test-token", ca: tls.cert, workspaceRoot: workDir },
    );
    assert.equal(registered.size, toolDefinitions.length);
    assert.equal(registered.size, 8);

    const caps = await registered.get("fleet.list_capabilities").execute({});
    assert.equal(caps[0].device_id, "win-1");
    assert.equal(caps[0].id, "shell.exec");

    // Independent task guard
    await assert.rejects(
      () => registered.get("fleet.dispatch_task").execute({
        task: makeBaseTask("child", { depends_on: ["parent"] }),
      }),
      /independent task required/,
    );

    // Paginated log tail truncated to 16 KiB
    const taskInfo = await registered.get("fleet.get_task").execute({ plan_id: "plan-1", task_id: "t1" });
    assert.equal(taskInfo.log_tail.length, 16384);
    assert.ok(taskInfo.log_tail.endsWith("B".repeat(100)));

    // Safe artifact save + symlink rejection
    const saved = await registered.get("fleet.get_artifacts").execute({
      plan_id: "plan-1",
      task_id: "t1",
      text: true,
      save_dir: "out/reports",
    });
    assert.equal(saved[0].text, payload.toString("utf8"));
    assert.equal(readFileSync(saved[0].saved_path, "utf8"), payload.toString("utf8"));

    // Symlink inside workspace must be rejected
    const outside = mkdtempSync(path.join(tmpdir(), "fleet-outside-"));
    try {
      mkdirSync(path.join(workDir, "sym"), { recursive: true });
      symlinkSync(outside, path.join(workDir, "sym", "escape"));
      await assert.rejects(
        () => registered.get("fleet.get_artifacts").execute({
          plan_id: "plan-1",
          task_id: "t1",
          save_dir: "sym/escape",
        }),
        /symlink workspace path rejected/,
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }

    dispose();
    assert.equal(registered.size, 0);
  } finally {
    server.close();
    rmSync(tls.dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});
