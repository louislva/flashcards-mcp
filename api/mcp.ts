import type { VercelRequest, VercelResponse } from "@vercel/node";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { KVStore } from "../src/kv-store.js";
import { registerTools } from "../src/tools.js";
import type { StoreBackend } from "../src/store.js";
import { validateAccessToken } from "../src/oauth.js";

// Public protocol metadata only. All tool calls (including reads), batches, and
// unknown methods require authentication before reaching the MCP transport.
const PUBLIC_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/list",
]);

// Defense in depth: discovery must never acquire a user-data backend, even if a
// future handler accidentally tries to use one during a public protocol method.
const discoveryStore: StoreBackend = {
  async load() { throw new Error("Authentication required to access flashcards."); },
  async save() { throw new Error("Authentication required to access flashcards."); },
};

export function createMcpHandler({
  validateToken = validateAccessToken,
  createStore = (userId: string): StoreBackend => new KVStore(userId),
} = {}) {
  return async function handler(req: VercelRequest, res: VercelResponse) {
    // CORS
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    const isDiscovery = req.method === "POST"
      && req.body !== null
      && typeof req.body === "object"
      && !Array.isArray(req.body)
      && PUBLIC_METHODS.has(req.body.method);

    // Discovery stays available with missing/expired credentials or an unavailable
    // auth backend. Protected requests still use the existing OAuth 401 challenge.
    const auth = req.headers.authorization;
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
    const userId = !isDiscovery && token ? await validateToken(token) : null;

    if (!isDiscovery && !userId) {
      const host = `https://${req.headers.host}`;
      res.setHeader(
        "WWW-Authenticate",
        `Bearer resource_metadata="${host}/.well-known/oauth-protected-resource"`
      );
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    // Create server + tools per request (stateless mode)
    const server = new McpServer({ name: "flashcard-mcp", version: "0.4.0" });
    registerTools(server, userId ? createStore(userId) : discoveryStore);

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

    res.on("close", () => {
      transport.close();
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
}

export default createMcpHandler();
