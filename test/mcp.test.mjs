import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import test from "node:test";
import { Redis } from "@upstash/redis";
import ts from "typescript";

// Real MCP transport and tool handlers, but no networked Redis or Google sign-in.
const records = new Map();
const accesses = [];
let authUnavailable = false;
Redis.fromEnv = () => ({
  async get(key) {
    accesses.push(key);
    if (authUnavailable) throw new Error("Auth backend unavailable");
    return records.get(key) ?? null;
  },
});

// Match Vercel's compilation of api/ (the project's build compiles src/ only).
const apiUrl = new URL("../api/mcp.ts", import.meta.url);
const source = await readFile(apiUrl, "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText.replace(/from "([^"]+)"/g, (_, specifier) => {
  const resolved = specifier.startsWith("../src/")
    ? new URL(specifier.replace("../src/", "../dist/"), apiUrl).href
    : import.meta.resolve(specifier);
  return `from "${resolved}"`;
});
const { createMcpHandler } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
const handler = createMcpHandler({
  createStore(userId) {
    const key = `user:${userId}:flashcards`;
    accesses.push(`createStore:${userId}`);
    return {
      async load() {
        accesses.push(key);
        return structuredClone(records.get(key) ?? { projects: [], flashcards: [] });
      },
      async save(value) {
        accesses.push(key);
        records.set(key, structuredClone(value));
      },
    };
  },
});

async function withServer(run) {
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      req.body = body ? JSON.parse(body) : undefined;
      res.status = (code) => { res.statusCode = code; return res; };
      res.json = (value) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(value));
        return res;
      };
      await handler(req, res);
    } catch (error) {
      res.statusCode = 500;
      res.end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/mcp`;
    await run(async (body, token, method = "POST") => {
      const response = await fetch(url, {
        method,
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      });
      const text = await response.text();
      const data = text.startsWith("event:")
        ? JSON.parse(text.split("\n").find(line => line.startsWith("data:")).slice(5))
        : text ? JSON.parse(text) : undefined;
      return { status: response.status, headers: response.headers, data };
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

const rpc = (method, params = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
const initialize = rpc("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "auth-regression-test", version: "1.0.0" },
});

// Keep scenarios sequential: they share the in-memory backend intentionally.
test("MCP discovery is public; all user-data tools remain authenticated", async () => {
  await withServer(async (request) => {
    records.set("oauth:token:valid-alice", { user_id: "alice" });
    records.set("oauth:token:valid-bob", { user_id: "bob" });

    // Discovery must not even consult the auth backend, including with a stale token.
    authUnavailable = true;
    for (const token of [undefined, "expired-token"]) {
      const started = await request(initialize, token);
      assert.equal(started.status, 200);
      assert.equal(started.data.result.serverInfo.name, "flashcard-mcp");
      assert.equal(started.headers.get("www-authenticate"), null);

      const listed = await request(rpc("tools/list"), token);
      assert.equal(listed.status, 200);
      assert.equal(listed.data.result.tools.length, 12);
      assert.ok(listed.data.result.tools.some(tool => tool.name === "list_projects"));
      assert.ok(listed.data.result.tools.every(tool => tool.inputSchema.type === "object"));

      const ping = await request(rpc("ping"), token);
      assert.equal(ping.status, 200);
      assert.deepEqual(ping.data.result, {});
      const notified = await request({ jsonrpc: "2.0", method: "notifications/initialized" }, token);
      assert.equal(notified.status, 202);
    }
    assert.deepEqual(accesses, []);
    authUnavailable = false;

    const listed = await request(rpc("tools/list"));
    for (const token of [undefined, "expired-token"]) {
      for (const tool of listed.data.result.tools) {
        const result = await request(rpc("tools/call", { name: tool.name, arguments: {} }), token);
        assert.equal(result.status, 401, tool.name);
        assert.match(result.headers.get("www-authenticate"), /^Bearer resource_metadata="https:\/\//);
        assert.equal(result.data.error, "Unauthorized");
      }
    }
    assert.ok(accesses.every(key => key.startsWith("oauth:token:")));

    // Don't let batches, method names in params, or HTTP methods bypass the gate.
    for (const body of [
      [rpc("tools/list"), rpc("tools/call", { name: "list_projects" })],
      rpc("tools/call", { method: "tools/list", name: "list_projects" }),
      rpc("unknown/method"),
    ]) {
      assert.equal((await request(body)).status, 401);
    }
    for (const method of ["GET", "DELETE"]) {
      assert.equal((await request(undefined, undefined, method)).status, 401);
    }

    const created = await request(rpc("tools/call", {
      name: "create_project", arguments: { name: "math", description: "Alice's project" },
    }), "valid-alice");
    assert.equal(created.status, 200);
    assert.equal(created.data.result.isError, undefined);
    assert.match(created.data.result.content[0].text, /Created project/);
    assert.equal(records.get("user:alice:flashcards").projects[0].name, "math");

    const alice = await request(rpc("tools/call", { name: "list_projects", arguments: {} }), "valid-alice");
    assert.equal(alice.status, 200);
    assert.match(alice.data.result.content[0].text, /Alice's project/);
    const bob = await request(rpc("tools/call", { name: "list_projects", arguments: {} }), "valid-bob");
    assert.equal(bob.status, 200);
    assert.match(bob.data.result.content[0].text, /No projects yet/);
    assert.equal(records.has("user:bob:flashcards"), false);

    const preflight = await request(undefined, undefined, "OPTIONS");
    assert.equal(preflight.status, 204);
  });
});
