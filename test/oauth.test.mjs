import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Redis } from "@upstash/redis";
import ts from "typescript";

// In-memory Redis: no credentials, live database, or Google sign-in required.
const records = new Map();
const writes = [];
Redis.fromEnv = () => ({
  async set(key, value, options) {
    records.set(key, value);
    writes.push({ key, value, options });
  },
  async get(key) { return records.get(key) ?? null; },
  async del(key) { records.delete(key); },
});
const oauthUrl = new URL("../dist/oauth.js", import.meta.url);
const oauth = await import(oauthUrl.href);
const source = await readFile(new URL("../api/token.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText.replace("../src/oauth.js", oauthUrl.href);
const { default: handler } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);

function response() {
  return {
    statusCode: 200,
    setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test("PKCE exchange stores and advertises the same one-year token lifetime", async () => {
  const verifier = "a-valid-pkce-verifier-for-the-test-only-1234567890";
  await oauth.saveAuthCode("test-code", {
    client_id: "test-client",
    redirect_uri: "https://example.com/callback",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    user_id: "test-user",
  });
  const req = { method: "POST", body: {
    grant_type: "authorization_code", code: "test-code", code_verifier: verifier,
    client_id: "test-client", redirect_uri: "https://example.com/callback",
  } };
  const res = response();
  await handler(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.expires_in, 365 * 24 * 60 * 60);
  assert.equal(res.body.token_type, "Bearer");
  const stored = writes.find(w => w.key === `oauth:token:${res.body.access_token}`);
  assert.equal(stored.options.ex, res.body.expires_in);
  assert.equal(await oauth.validateAccessToken(res.body.access_token), "test-user");
  assert.equal(await oauth.validateAccessToken("unknown-token"), null);

  const replay = response();
  await handler(req, replay);
  assert.equal(replay.statusCode, 400);
  assert.equal(replay.body.error, "invalid_grant");
});
