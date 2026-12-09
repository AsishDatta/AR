import http from "node:http";
import zlib from "node:zlib";
import { isAllowedBridgePath, isLanHost } from "../src/bridge/contract.js";
import { attachPoseRelay } from "./poseRelay.js";

const MAX_BYTES = 150 * 1024 * 1024;
const TIMEOUT_MS = 20000;

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded) return;
  const raw = Buffer.from(JSON.stringify(body));
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", String(raw.length));
  res.end(raw);
}

/** Pages on the hosted Vercel site call this proxy through the public tunnel. */
function isVercelViewerOrigin(origin) {
  let host = "";
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:") return false;
    host = url.hostname;
  } catch {
    return false;
  }
  return (
    host === "ar-iota-orcin.vercel.app" ||
    host === "ar-asishs-projects-58d24a66.vercel.app" ||
    host.endsWith("-asishs-projects-58d24a66.vercel.app")
  );
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!origin || !isVercelViewerOrigin(origin)) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Max-Age", "600");
}

function decodeBody(buffer, encoding) {
  const enc = String(encoding || "").toLowerCase();
  if (enc.includes("gzip")) return zlib.gunzipSync(buffer);
  if (enc.includes("deflate")) return zlib.inflateSync(buffer);
  return buffer;
}

/**
 * Same-origin proxy so the HTTPS WebXR page can reach the Living hologram bridge.
 * GET/HEAD for meshes, volumes (.raw / .raw.gz), and JSON.
 * Cut plane is Windows-authoritative via /pose.json (no receiver PUT).
 */
export function handleBridgeProxy(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname !== "/api/bridge") return false;

  applyCors(req, res);
  const method = req.method || "GET";
  if (method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return true;
  }
  if (method !== "GET" && method !== "HEAD") {
    sendJson(res, 405, { error: "Method not allowed." });
    return true;
  }

  const host = (url.searchParams.get("host") || "").trim();
  const port = Number(url.searchParams.get("port") || "8765");
  const path = url.searchParams.get("path") || "";
  const authorization = req.headers.authorization || "";

  if (!isLanHost(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    sendJson(res, 400, { error: "Host must be a local-network address (same Wi-Fi or hotspot)." });
    return true;
  }
  if (!isAllowedBridgePath(path)) {
    sendJson(res, 400, { error: "That bridge path is not allowed." });
    return true;
  }
  if (!authorization.startsWith("Bearer ") || authorization.slice(7).trim().length === 0) {
    sendJson(res, 400, { error: "Enter the pairing token." });
    return true;
  }

  let settled = false;
  const fail = (status, error) => {
    if (settled) return;
    settled = true;
    sendJson(res, status, { error });
  };

  const headers = {
    Authorization: authorization,
    Accept: "*/*",
    "Accept-Encoding": "gzip, deflate, identity",
    Connection: "close",
  };

  const upstream = http.request(
    {
      protocol: "http:",
      hostname: host,
      port,
      path,
      method,
      headers,
      timeout: TIMEOUT_MS,
    },
    (up) => {
      const chunks = [];
      let size = 0;
      up.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          upstream.destroy();
          fail(502, `Response too large for ${path}`);
          return;
        }
        chunks.push(chunk);
      });
      up.on("end", () => {
        if (settled) return;
        let body;
        try {
          body = decodeBody(Buffer.concat(chunks), up.headers["content-encoding"]);
        } catch {
          fail(502, "Bridge response could not be decoded.");
          return;
        }
        settled = true;
        res.statusCode = up.statusCode || 502;
        res.setHeader("Content-Type", up.headers["content-type"] || "application/octet-stream");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Length", String(body.length));
        if (up.headers.etag) res.setHeader("ETag", up.headers.etag);
        if (method === "HEAD") res.end();
        else res.end(body);
      });
    },
  );

  upstream.on("timeout", () => {
    upstream.destroy();
    fail(504, `Timed out contacting ${host}:${port}. Same Wi-Fi or hotspot? Firewall open for TCP ${port}?`);
  });
  upstream.on("error", (err) => {
    const refused = err.code === "ECONNREFUSED";
    fail(
      502,
      refused
        ? `Connection refused at ${host}:${port}. Is the hologram bridge running?`
        : `Cannot reach ${host}:${port}. ${err.message}`,
    );
  });

  upstream.end();
  return true;
}

export function bridgeProxyPlugin() {
  const middleware = (req, res, next) => {
    if (!handleBridgeProxy(req, res)) next();
  };
  return {
    name: "holo-bridge-proxy",
    configureServer(server) {
      server.middlewares.use(middleware);
      if (server.httpServer) attachPoseRelay(server.httpServer);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
      if (server.httpServer) attachPoseRelay(server.httpServer);
    },
  };
}
