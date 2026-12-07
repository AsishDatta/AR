# Web Receiver Connection — Hologram Bridge

> **SECONDARY DISPLAY ONLY — NOT FOR SURGICAL NAVIGATION.**
> Show a persistent, non-dismissible banner on every web / WebXR view.
> Windows remains the sole clinical source of truth.

This document is the **browser / web** client contract for the Windows hologram
bridge (`app/core/streaming/`). Prefer this over the Kotlin / Unity docs when
building a Three.js, Babylon.js, or WebXR receiver.

Browsers **cannot open raw UDP sockets**. Use HTTP for everything:

| Concern | Web path |
|---|---|
| Health / ports | `GET /health` |
| Scene + mesh list | `GET /manifest.json` |
| Mesh bodies | `GET /meshes/<id>.stl` |
| Plans | `GET /plans.json` |
| Live tool pose | `GET /pose.json` (poll) |

Native apps may still use UDP `POSE` at 60 Hz; web clients poll `/pose.json`
instead (same tip, rotation, and fail-closed flags).

---

## 1. Enable the bridge on Windows

1. In the nav app, enable **Hologram / AR bridge** and note:
   - HTTP host (workstation LAN IP, e.g. `192.168.1.42`)
   - HTTP port (default **8765**)
   - Pairing token (Bearer secret)
2. Confirm Windows Firewall allows inbound **TCP 8765** on the LAN.
3. From the same machine or another device on the LAN:

```bash
curl -H "Authorization: Bearer <token>" http://<host>:8765/health
```

Expect JSON with `"non_navigational": true`, `udp_port`, and `scene_version`.

---

## 2. Auth & headers

Every request **must** include:

```http
Authorization: Bearer <pairing_token>
```

Every response carries:

```http
X-Non-Navigational-Display: true
```

Optional on mesh / manifest downloads:

```http
Accept-Encoding: gzip
If-None-Match: "<etag-or-sha256>"
```

`304 Not Modified` means reuse the cached body.

### CORS / same-origin note

The bridge does **not** emit CORS headers. Browser pages served from another
origin will be blocked. Use one of:

1. Serve the web UI from a tiny same-LAN reverse proxy that adds CORS and
   forwards to `http://<host>:8765`, or
2. Host the page from Electron / Capacitor / a local Node proxy that can call
   the bridge without CORS, or
3. Open the receiver as a file/app that talks to the bridge via a backend
   (not bare cross-origin `fetch` from an unrelated HTTPS site).

---

## 3. Connection sequence (web)

```text
1. GET /health
2. GET /manifest.json
3. For each meshes[] entry → GET /meshes/<id>.stl  (verify sha256)
4. Optional: GET /plans.json
5. Poll GET /pose.json at ~30–60 Hz
6. When pose.scene_version (via UDP/native) or manifest ETag changes /
   health.scene_version bumps → re-fetch /manifest.json and missing meshes
```

Web clients typically re-fetch `/manifest.json` when:

- `GET /health` reports a newer `scene_version`, or
- Tool look-ahead appears/disappears (`tool_ext_0` / `tool_traj_0` added or
  removed from `meshes[]`), or
- User toggles isolate / level presets on Windows.

Poll `/health` every few seconds if you are not using interactive UDP `SCENE`.

---

## 4. HTTP endpoints

| Method & Path | Purpose |
|---|---|
| `GET /health` | Readiness, `udp_port`, `scene_version`, `plans_version`, policy flags |
| `GET /manifest.json` | Scene metadata + `meshes[]` (ids, roles, urls, sha256, `color_rgba`, bounds) |
| `GET /meshes/<id>.stl` | Binary STL, CT **LPS mm**, tip-centered for tools |
| `GET /plans.json` | Anonymized screws / rods (`schema: "hologram.plans/1"`) |
| `GET /pose.json` | Latest tool pose JSON (browser substitute for UDP POSE) |

All payloads are PHI-free. Units are **millimeters** in frame **`LPS`**.

### `/pose.json` shape

```json
{
  "tip_mm": [x, y, z],
  "rotation_world": [r00, r01, r02, r10, r11, r12, r20, r21, r22],
  "flags": 55,
  "tool_visible": true,
  "live_displayable": true,
  "confidence": 1.0,
  "tool_id_hash": 1234567890,
  "source_ts_ms": 0,
  "t_mono_ms": 123456,
  "age_ms": 12,
  "stale_timeout_ms": 250,
  "non_navigational": true,
  "focus_tool_enabled": true
}
```

`rotation_world` is row-major 3×3 in CT LPS (`det = +1`). Tip is the tool tip
in LPS mm.

### Fail-closed display (required)

Hide **all** tool meshes whenever any of these is true:

- `live_displayable === false`
- `tool_visible === false`
- `(flags & 0x0008) !== 0`  (`STALE`)
- `age_ms > stale_timeout_ms`
- `confidence <= 0`

Do not keep the last good pose on screen after timeout.

Flag bits (same as UDP):

| Bit | Name |
|---|---|
| `0x0001` | `REGISTRATION_VALID` |
| `0x0002` | `FACET_LIVE` |
| `0x0004` | `TRACKING_VALID` |
| `0x0008` | `STALE` |
| `0x0010` | `TOOL_VISIBLE` |
| `0x0020` | `NON_NAVIGATIONAL_SECONDARY` (always set) |

---

## 5. Coordinates: LPS mm → Three.js / WebGL meters

Windows streams **right-handed DICOM LPS** (+X Left, +Y Posterior, +Z Superior)
in **mm**.

Recommended mapping (also in `/manifest.json` as
`recommended_lps_to_ar_rotation`, `det = +1`):

```text
x_gl = +x_lps * 0.001
y_gl = +z_lps * 0.001
z_gl = -y_lps * 0.001
```

For a point `p_lps = [x, y, z]` mm:

```js
function lpsMmToGlMeters(p) {
  return [p[0] * 0.001, p[2] * 0.001, -p[1] * 0.001];
}
```

For the 3×3 LPS rotation `R` (row-major from `/pose.json`):

```js
// M maps LPS → OpenGL meters axes (same as recommended matrix)
const M = [
  [1, 0, 0],
  [0, 0, 1],
  [0, -1, 0],
];
// R_gl = M @ R_lps @ M^{-1}   (M^{-1} == M^T here up to sign; use full multiply)
```

Keep vertebra STLs, screws, and the tool under **one shared LPS content root**
so inspect gestures (orbit / pan / scale) never break relative alignment.

Binary STL triangles are already LPS mm. After converting vertices to meters,
keep winding consistent with your engine’s front-face convention.

---

## 6. Tool meshes (multi-mesh — required)

Do **not** hard-code only `tool_0`. Load **every** manifest entry with
`role === "tool"` and apply the **same** tip + rotation from `/pose.json` to
each. Tint from each entry’s `color_rgba`.

| Mesh id | Typical color | Meaning |
|---|---|---|
| `tool_0` | gold `≈ [0.98, 0.48, 0.06, 1]` | Parametric / STL tool body (tip at origin) |
| `tool_ext_0` | green `≈ [0.12, 0.92, 0.28, 0.95]` (red if warning) | Virtual tip extension cylinder+cone |
| `tool_traj_0` | blue `≈ [0.15, 0.45, 1.0, 0.95]` | Dashed look-ahead tube when extension length is 0 |

Rules:

1. Geometry is **tip-local** (tip at origin, shaft along local axis).
2. Parent all tool meshes under one `ToolRoot` transformed by tip + `R`.
3. When Windows hides look-ahead or changes extension length, `scene_version`
   bumps and those mesh ids may appear/disappear — re-fetch the manifest.
4. Anatomy meshes use roles `vertebra_level`, `vertebra_isolated`,
   `patient_surface` — do not parent them to the tool pose.

---

## 7. Minimal browser client sketch

```js
const HOST = "http://192.168.1.42:8765";
const TOKEN = "devtoken"; // from Windows pairing UI

async function api(path, { binary = false } = {}) {
  const res = await fetch(`${HOST}${path}`, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Accept-Encoding": "gzip",
    },
  });
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
  return binary ? res.arrayBuffer() : res.json();
}

async function bootstrap(scene) {
  const health = await api("/health");
  console.assert(health.non_navigational === true);

  const manifest = await api("/manifest.json");
  // Show non_navigational_warning banner from manifest.

  for (const m of manifest.meshes) {
    const buf = await api(m.url, { binary: true });
    // optional: verify SHA-256 of buf against m.sha256
    const mesh = loadBinaryStl(buf); // your STL → Three.js BufferGeometry
    applyColor(mesh, m.color_rgba);
    if (m.role === "tool") {
      scene.toolRoot.add(mesh);
    } else {
      scene.anatomyRoot.add(mesh);
    }
  }
}

function poseIsLive(p) {
  if (!p.live_displayable || !p.tool_visible) return false;
  if ((p.flags & 0x0008) !== 0) return false;
  if (p.age_ms != null && p.age_ms > p.stale_timeout_ms) return false;
  return p.confidence > 0;
}

async function pollPose(toolRoot) {
  const p = await api("/pose.json");
  toolRoot.visible = poseIsLive(p);
  if (!toolRoot.visible) return;

  const t = lpsMmToGlMeters(p.tip_mm);
  toolRoot.position.set(t[0], t[1], t[2]);
  toolRoot.quaternion.setFromRotationMatrix(
    lpsRotationToGlMatrix(p.rotation_world)
  );
}

// ~30–60 Hz; prefer requestAnimationFrame + throttle, not blocking awaits in a tight loop
setInterval(() => { pollPose(toolRoot).catch(console.warn); }, 20);
```

Replace `loadBinaryStl` / `applyColor` / `lpsRotationToGlMatrix` with your
engine helpers. Keep anatomy under a separate root that is **not** driven by
`/pose.json`.

---

## 8. Scene modes & inspect (local only)

From `/manifest.json`:

- `scene_mode`: `FULL_SPINE` | `SPINE_PLUS_FOCUS` | `ISOLATED_VERTEBRA`
- `inspect_hint.inspect_is_local_only === true` → orbit / pan / scale stay on
  the client; **do not** send transforms back to Windows for view inspect.
- `show_tool_on_focus` / `focus_tool_enabled` → optionally mirror the live tool
  under the focus vertebra root as well (same pose).

Interactive UDP v2 commands (`SELECT_LEVEL`, screw edit, etc.) are optional for
web. If you need them, use a small native or Node UDP sidecar; pure browsers
cannot send those packets. View-only web receivers only need HTTP + `/pose.json`.

---

## 9. Verification checklist

1. Banner: “SECONDARY DISPLAY ONLY — NOT FOR SURGICAL NAVIGATION” always visible.
2. `GET /health` → 200 with matching Bearer token; 401 if token wrong.
3. Manifest lists anatomy + `tool_0`; with look-ahead on, also `tool_ext_0` or
   `tool_traj_0`, each with distinct `color_rgba`.
4. STL sha256 matches manifest; tip of `tool_*` meshes sits at local origin.
5. Poll `/pose.json`: when Windows tracking is live, tool follows tip; on facet
   loss / stale age, tool **disappears** within `stale_timeout_ms`.
6. Gold body + green extension or blue traj colors match the desktop 3D view.
7. Moving the web inspect root does not desync tool vs anatomy.

### Smoke against the standalone server

```powershell
python -m app.core.streaming.standalone_test_server --spine --token devtoken
```

Then open your web receiver pointed at `http://127.0.0.1:8765` with token
`devtoken`, or use the Python smoke client for HTTP/UDP sanity:

```powershell
python -m app.core.streaming.test_receiver --host 127.0.0.1 --port 8765 --token devtoken
```

---

## 10. Related docs

| Doc | Audience |
|---|---|
| **This file** | Browser / WebXR / Three.js receivers |
| `docs/ar_unity_client.md` | Unity + AR Foundation (UDP + interactive v2) |
| `docs/ar_aura_kotlin_client.md` | Native Android / Kotlin (UDP) |

Wire formats for UDP `POSE` / `HELLO` remain defined in
`app/core/streaming/protocol.py` for native clients; web clients should treat
`/pose.json` as the authoritative live pose mirror.
