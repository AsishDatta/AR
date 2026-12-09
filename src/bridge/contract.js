/**
 * Living hologram-bridge HTTP contract.
 * Matches `BridgeClient` / `SceneManifest` in the Living app:
 *   Authorization: Bearer <pairing_token>
 *   GET /manifest.json
 *   GET <mesh.url>   (binary STL, CT LPS millimetres)
 */

export const DEFAULT_HTTP_PORT = 8765;
export const DEFAULT_LPS_TO_AR = [1, 0, 0, 0, 0, 1, 0, -1, 0];

const MESH_PATH = /^\/meshes\/[A-Za-z0-9._-]+\.stl$/;
/** Official bridge: `/volumes/<id>.raw.gz` or `/volumes/<id>.raw`. */
const VOLUME_PATH = /^\/volumes\/[A-Za-z0-9._-]+\.raw(?:\.gz)?$/;

export function isLanHost(host) {
  const h = String(host || "").trim().toLowerCase();
  if (!h || /[\s/@\\]/.test(h)) return false;
  if (h === "localhost" || h.endsWith(".local")) return true;
  if (!h.includes(".") && !h.includes(":")) return true;
  const parts = h.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

/** Accepts "192.168.137.1", "192.168.137.1:8765", or "http://192.168.137.1:8765". */
export function parseBridgeHost(input) {
  let raw = String(input || "").trim();
  raw = raw.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (!raw) throw new Error("Enter the bridge host.");
  let host = raw;
  let port = DEFAULT_HTTP_PORT;
  const colon = raw.lastIndexOf(":");
  if (colon !== -1) {
    host = raw.slice(0, colon);
    port = Number(raw.slice(colon + 1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Bridge port must be between 1 and 65535.");
    }
  }
  if (!host || !isLanHost(host)) {
    throw new Error("Host must be a local-network address (same Wi-Fi or hotspot).");
  }
  return { host, port };
}

const RELAY_STORAGE_KEY = "holoview.bridgeRelay";

/** "https://name.trycloudflare.com/anything" → "https://name.trycloudflare.com". */
export function normalizeRelayOrigin(raw) {
  let value = String(raw || "").trim();
  if (!value) return "";
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "";
  return url.origin;
}

/** The hosted site has no LAN route. It must call the tunnel on the bridge PC. */
export function pageNeedsPublicRelay() {
  if (typeof location === "undefined") return false;
  return location.hostname.endsWith(".vercel.app");
}

export function getBridgeRelayOrigin() {
  if (!pageNeedsPublicRelay()) return "";
  let raw = "";
  try {
    raw = localStorage.getItem(RELAY_STORAGE_KEY) || "";
  } catch {
    /* storage blocked */
  }
  if (!raw && typeof document !== "undefined") {
    raw = document.getElementById("bridge-relay")?.value || "";
  }
  return normalizeRelayOrigin(raw);
}

export function rememberBridgeRelay(raw) {
  const origin = normalizeRelayOrigin(raw);
  try {
    if (origin) localStorage.setItem(RELAY_STORAGE_KEY, origin);
    else localStorage.removeItem(RELAY_STORAGE_KEY);
  } catch {
    /* storage blocked */
  }
  return origin;
}

export function bridgeProxyUrl(host, port, path) {
  const q = new URLSearchParams({
    host,
    port: String(port),
    path,
  });
  const relay = getBridgeRelayOrigin();
  const base = relay ? `${relay}/api/bridge` : "/api/bridge";
  return `${base}?${q.toString()}`;
}

export function bridgePoseSocketUrl() {
  const relay = getBridgeRelayOrigin();
  if (relay) {
    const url = new URL(relay);
    const proto = url.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${url.host}/api/bridge-pose`;
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/api/bridge-pose`;
}

export function isAllowedBridgePath(path) {
  return (
    path === "/health" ||
    path === "/manifest.json" ||
    path === "/plans.json" ||
    path === "/pose.json" ||
    MESH_PATH.test(path) ||
    VOLUME_PATH.test(path)
  );
}

/** Volume URLs in the manifest are bridge paths (`/volumes/<id>.raw[.gz]`). */
export function volumeRequestPath(url) {
  if (typeof url !== "string" || !url.trim()) throw new Error("Volume has no url.");
  let path = url.trim();
  if (path.includes("://")) {
    let parsed;
    try {
      parsed = new URL(path);
    } catch {
      throw new Error("Volume url is not a bridge path.");
    }
    path = parsed.pathname;
  }
  path = path.split("?")[0].split("#")[0];
  if (!VOLUME_PATH.test(path)) {
    throw new Error(`Unexpected volume path "${path}".`);
  }
  return path;
}

/** Mesh URLs in the manifest are bridge paths (`/meshes/<id>.stl`), never a public URL. */
export function meshRequestPath(url) {
  if (typeof url !== "string" || !url.trim()) throw new Error("Mesh has no url.");
  let path = url.trim();
  if (path.includes("://")) {
    let parsed;
    try {
      parsed = new URL(path);
    } catch {
      throw new Error("Mesh url is not a bridge path.");
    }
    path = parsed.pathname;
  }
  path = path.split("?")[0].split("#")[0];
  if (!isAllowedBridgePath(path) || !path.endsWith(".stl")) {
    throw new Error(`Unexpected mesh path "${path}".`);
  }
  return path;
}

export function rotationIsProper(r, tol = 1e-3) {
  if (!r || r.length !== 9 || r.some((v) => !Number.isFinite(v))) return false;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      let dot = 0;
      for (let k = 0; k < 3; k++) dot += r[i * 3 + k] * r[j * 3 + k];
      if (Math.abs(dot - (i === j ? 1 : 0)) > tol) return false;
    }
  }
  const det =
    r[0] * (r[4] * r[8] - r[5] * r[7]) -
    r[1] * (r[3] * r[8] - r[5] * r[6]) +
    r[2] * (r[3] * r[7] - r[4] * r[6]);
  return det > 0;
}

function parseRotation(raw) {
  if (!Array.isArray(raw)) throw new Error("Manifest has no LPS to AR rotation.");
  const out = new Array(9);
  if (raw.length === 3 && raw.every((row) => Array.isArray(row) && row.length === 3)) {
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 3; col++) out[row * 3 + col] = Number(raw[row][col]);
    }
  } else if (raw.length === 9) {
    for (let i = 0; i < 9; i++) out[i] = Number(raw[i]);
  } else {
    throw new Error("LPS to AR rotation must be 3x3.");
  }
  if (!rotationIsProper(out)) {
    throw new Error("LPS to AR rotation is not a proper rotation (mirroring risk).");
  }
  return out;
}

function optFloats(json, key, n) {
  const arr = json[key];
  if (!Array.isArray(arr) || arr.length !== n) return null;
  const out = arr.map(Number);
  if (out.some((v) => !Number.isFinite(v))) return null;
  return out;
}

function parseMesh(m) {
  if (!m || typeof m !== "object") throw new Error("Malformed mesh entry.");
  const bounds = m.bounds_mm;
  if (!Array.isArray(bounds) || bounds.length !== 6) {
    throw new Error(`Mesh ${m.id || "?"} has no bounds.`);
  }
  const color = Array.isArray(m.color_rgba) ? m.color_rgba.map(Number) : [1, 1, 1, 1];
  const format = String(m.format || "");
  if (format !== "stl_binary" && format !== "stl") {
    throw new Error(`Mesh ${m.id}: unsupported format "${format}".`);
  }
  return {
    id: String(m.id),
    role: String(m.role),
    format,
    url: meshRequestPath(m.url),
    sha256: String(m.sha256 || "").toLowerCase(),
    triangleCount: Number(m.triangle_count) || 0,
    boundsMm: bounds.map(Number),
    colorRgba: [0, 1, 2, 3].map((i) => (Number.isFinite(color[i]) ? color[i] : 1)),
    opacity: Math.min(1, Math.max(0, Number.isFinite(Number(m.opacity)) ? Number(m.opacity) : 1)),
    level: m.level ? String(m.level) : null,
  };
}


function parseVolume(v) {
  if (!v || typeof v !== "object") throw new Error("Malformed volume entry.");
  if (String(v.role) !== "vertebra_mask") throw new Error(`Unsupported volume role "${v.role}".`);
  const format = String(v.format || "");
  if (format !== "raw_u8_gzip" && format !== "raw_u8") {
    throw new Error(`Unsupported volume format "${format}".`);
  }
  const dims = Array.isArray(v.dims) ? v.dims.map(Number) : null;
  const spacing = Array.isArray(v.spacing_mm) ? v.spacing_mm.map(Number) : null;
  const origin = Array.isArray(v.origin_mm_lps) ? v.origin_mm_lps.map(Number) : null;
  if (!dims || dims.length !== 3 || dims.some((d) => !Number.isInteger(d) || d < 2)) {
    throw new Error(`Volume ${v.id || "?"}: invalid dims.`);
  }
  if (!spacing || spacing.length !== 3 || spacing.some((s) => !Number.isFinite(s) || s <= 0)) {
    throw new Error(`Volume ${v.id || "?"}: invalid spacing_mm.`);
  }
  if (!origin || origin.length !== 3 || origin.some((o) => !Number.isFinite(o))) {
    throw new Error(`Volume ${v.id || "?"}: invalid origin_mm_lps.`);
  }
  const bounds = Array.isArray(v.bounds_mm) ? v.bounds_mm.map(Number) : null;
  let direction = null;
  if (Array.isArray(v.direction_3x3)) {
    try {
      direction = parseRotation(v.direction_3x3);
    } catch {
      direction = null;
    }
  }
  const color = Array.isArray(v.color_rgba) ? v.color_rgba.map(Number) : [0.86, 0.84, 0.8, 1];
  return {
    id: String(v.id),
    role: "vertebra_mask",
    level: String(v.level || ""),
    format,
    url: volumeRequestPath(v.url),
    sha256: String(v.sha256 || "").toLowerCase(),
    dims,
    spacingMm: spacing,
    originMmLps: origin,
    boundsMm: bounds && bounds.length === 6 && bounds.every(Number.isFinite) ? bounds : null,
    direction3x3: direction,
    colorRgba: [0, 1, 2, 3].map((i) => (Number.isFinite(color[i]) ? color[i] : i === 3 ? 1 : 0.85)),
    opacity: Math.min(1, Math.max(0, Number.isFinite(Number(v.opacity)) ? Number(v.opacity) : 1)),
  };
}

/** Parses `GET /manifest.json`. An empty mesh list is valid (nothing exported yet). */
export function parseManifest(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("Manifest is not valid JSON.");
  }
  if (Number(json.protocol_version) !== 1) throw new Error("Unsupported bridge protocol version.");
  if (json.coordinate_frame !== "LPS" || json.units !== "mm") {
    throw new Error("Unsupported coordinate frame (expected LPS in mm).");
  }
  const meshes = Array.isArray(json.meshes) ? json.meshes.map(parseMesh) : [];
  const volumes = Array.isArray(json.volumes) ? json.volumes.map(parseVolume) : [];
  const availableLevels = Array.isArray(json.available_levels)
    ? json.available_levels.map((lv) => String(lv || "").trim()).filter(Boolean)
    : [];
  return {
    sceneId: String(json.scene_id || ""),
    sceneVersion: Number(json.scene_version) || 0,
    warning: String(json.non_navigational_warning || "Secondary display. Not for navigation."),
    lpsToAr: parseRotation(json.recommended_lps_to_ar_rotation),
    udpPort: Number(json.udp_port),
    meshes,
    volumes,
    cutPlaneSupported: json.cut_plane_supported !== false,
    xrayVision: json.xray_vision === true,
    capabilities: Array.isArray(json.capabilities)
      ? json.capabilities.map((c) => String(c || "").trim()).filter(Boolean)
      : [],
    sceneMode: String(json.scene_mode || "FULL_SPINE"),
    activeLevel: json.active_level ? String(json.active_level) : null,
    focusLevel: json.focus_level ? String(json.focus_level) : null,
    focusMeshId: json.focus_mesh_id ? String(json.focus_mesh_id) : null,
    availableLevels,
    focusCenterMm: optFloats(json, "focus_center_mm", 3) || optFloats(json, "focus_centroid_mm", 3),
    focusExtentM: optFloats(json, "focus_extent_m", 3),
    sceneBoundsMm: optFloats(json, "scene_bounds_mm", 6),
    sceneCenterMm: optFloats(json, "scene_center_mm", 3),
    sceneExtentM: optFloats(json, "scene_extent_m", 3),
    mmToMeters: Number.isFinite(Number(json.mm_to_meters)) ? Number(json.mm_to_meters) : 0.001,
  };
}

/**
 * Fit scale from bridge `scene_extent_m` (AR metres after LPS→AR).
 * Matches Aura: liveFitScale = targetMeters / max(extent), no bbox recentre.
 */
export function fitScaleFromExtent(sceneExtentM, targetMeters = 0.35) {
  if (!sceneExtentM || sceneExtentM.length < 3) return null;
  const maxExtent = Math.max(sceneExtentM[0], sceneExtentM[1], sceneExtentM[2], 1e-4);
  return targetMeters / maxExtent;
}

/** AR extent (m) from LPS bounds_mm using the same axis remap as the streaming bridge. */
export function arExtentFromBoundsMm(boundsMm, mmToMeters = 0.001) {
  if (!boundsMm || boundsMm.length < 6) return null;
  const [xmin, xmax, ymin, ymax, zmin, zmax] = boundsMm;
  return [
    Math.max(0, xmax - xmin) * mmToMeters,
    Math.max(0, zmax - zmin) * mmToMeters,
    Math.max(0, ymax - ymin) * mmToMeters,
  ];
}

/**
 * DICOM LPS millimetres → AR metres. Same proper rotation the Living app bakes:
 * AR.x = +LPS.x, AR.y = +LPS.z, AR.z = −LPS.y, then × 0.001, after subtracting center.
 */
export function lpsPointToArMeters(x, y, z, center, rotation = DEFAULT_LPS_TO_AR) {
  const dx = x - center[0];
  const dy = y - center[1];
  const dz = z - center[2];
  const s = 0.001;
  const r = rotation;
  return [
    (r[0] * dx + r[1] * dy + r[2] * dz) * s,
    (r[3] * dx + r[4] * dy + r[5] * dz) * s,
    (r[6] * dx + r[7] * dy + r[8] * dz) * s,
  ];
}

/** Shared anatomy center. Tool meshes are excluded, matching AuraActivity. */
export function anatomyCenterMm(manifest) {
  if (manifest.sceneCenterMm) return manifest.sceneCenterMm.slice();
  let lo = [Infinity, Infinity, Infinity];
  let hi = [-Infinity, -Infinity, -Infinity];
  let any = false;
  for (const mesh of manifest.meshes) {
    if (mesh.role === "tool" || !mesh.boundsMm) continue;
    const b = mesh.boundsMm;
    const mn = [b[0], b[2], b[4]];
    const mx = [b[1], b[3], b[5]];
    any = true;
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], mn[k]);
      hi[k] = Math.max(hi[k], mx[k]);
    }
  }
  if (!any) return [0, 0, 0];
  return lo.map((v, k) => (v + hi[k]) / 2);
}
