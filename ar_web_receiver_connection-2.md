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
| Mask-solid volumes | `GET /volumes/<id>.raw.gz` (gzip **file**; gunzip → uint8) |
| Plans | `GET /plans.json` |
| Live tool pose + cut plane | `GET /pose.json` (poll) |

Native apps may still use UDP `POSE` at 60 Hz; web clients poll `/pose.json`
instead (same tip, rotation, and fail-closed flags).

**Solid cut plane (native / WebXR):** poll `/pose.json` **or** listen for UDP
`MSG_CUT_PLANE` (`0x05`, 36 bytes) sent with every pose tick — the fixed 88-byte
`POSE` packet does **not** carry the cut plane. Do **not** clip STL shells with a
plain GPU clip alone (that opens a hollow hole). Use **stencil-capped** clipping
(Three.js `ClippingStencil` / CSG-cap pattern) so each cut vertebra shows an
opaque filled bone face. Optional `volumes[]` masks remain available for true
volume fill; stencil caps on closed STL shells are the required solid-cut path.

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
6. When pose.scene_version or pose.tool_mesh_sig changes →
   re-fetch /manifest.json and re-download any mesh whose sha256 changed
```

**Tip +/- lives only on Windows.** The web client must not invent extension
length. After each +/- Windows rebuilds `tool_ext_0` / `tool_traj_0` and bumps
`scene_version`. Detect that on the **pose poll** (not a slow `/health` poll):

- `pose.scene_version` increased, **or**
- `pose.tool_mesh_sig` changed

Then:

1. `GET /manifest.json`
2. For every `role === "tool"` entry, if `sha256` differs from cache (or the
   mesh id is new), `GET` the STL again — **do not keep an old `tool_ext_0`
   just because the id is unchanged**
3. Replace meshes under `ToolRoot`, keep using the same tip + rotation

`/health` remains useful for readiness; it is not the primary tip-extension
change signal for web clients.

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
  "focus_tool_enabled": true,
  "scene_version": 12,
  "plans_version": 4,
  "tool_mesh_sig": "a1b2c3d4e5f60718"
}
```

`rotation_world` is row-major 3×3 in CT LPS (`det = +1`). Tip is the tool tip
in LPS mm.

`scene_version` / `tool_mesh_sig` change whenever Windows re-exports tool
look-ahead meshes (tip +/- / hide). Use them on the same ~50 Hz poll as the tip
pose so the receiver stays in sync with the main app.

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
| `tool_0` | surgical orange `≈ [0.98, 0.48, 0.06, 1]` | Tool body Ø4 mm (−mm bakes tip retract into mesh) |
| `tool_ext_0` | green / red | +mm green ahead of tip; −mm red ghost at previous tip |
| `tool_traj_0` | blue `≈ [0.15, 0.45, 1.0, 0.95]` | Dashed look-ahead from tip (✕ toggles; stays at tip on −mm) |

Rules:

1. Geometry is **tip-local** (tip at origin, shaft along local axis).
2. Parent all tool meshes under one `ToolRoot` transformed by tip + `R`.
3. On `pose.scene_version` / `pose.tool_mesh_sig` change: re-fetch the
   manifest and **re-download tool STLs when `sha256` changes** (length
   changes keep id `tool_ext_0` but replace geometry).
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

let lastSceneVersion = -1;
let lastToolMeshSig = "";
let reloadingTools = false;

async function reloadToolMeshes(scene) {
  const manifest = await api("/manifest.json");
  // Remove previous tool children, then load every role==="tool" by sha256.
  clearToolChildren(scene.toolRoot);
  for (const m of manifest.meshes) {
    if (m.role !== "tool") continue;
    const buf = await api(m.url, { binary: true });
    const mesh = loadBinaryStl(buf);
    applyColor(mesh, m.color_rgba);
    scene.toolRoot.add(mesh);
  }
}

async function pollPose(scene) {
  const p = await api("/pose.json");
  if (
    !reloadingTools &&
    (p.scene_version !== lastSceneVersion || p.tool_mesh_sig !== lastToolMeshSig)
  ) {
    reloadingTools = true;
    try {
      await reloadToolMeshes(scene);
      lastSceneVersion = p.scene_version;
      lastToolMeshSig = p.tool_mesh_sig;
    } finally {
      reloadingTools = false;
    }
  }

  const toolRoot = scene.toolRoot;
  toolRoot.visible = poseIsLive(p);
  if (!toolRoot.visible) return;

  const t = lpsMmToGlMeters(p.tip_mm);
  toolRoot.position.set(t[0], t[1], t[2]);
  toolRoot.quaternion.setFromRotationMatrix(
    lpsRotationToGlMatrix(p.rotation_world)
  );
}

// ~30–60 Hz; prefer requestAnimationFrame + throttle, not blocking awaits in a tight loop
setInterval(() => { pollPose(scene).catch(console.warn); }, 20);
```

Replace `loadBinaryStl` / `applyColor` / `lpsRotationToGlMatrix` with your
engine helpers. Keep anatomy under a separate root that is **not** driven by
`/pose.json`.

---

## 8. Solid vertebrae + cut plane (web / XR AR)

Windows streams **segmented** anatomy only — closed per-level STL shells plus
optional mask-solid occupancy volumes (no CT HU). The receiver cannot segment CT.

### Anatomy payloads

| Asset | Manifest | Purpose |
|---|---|---|
| Closed STL shell | `meshes[]` role `vertebra_level` / `vertebra_isolated` | Surface cortex only (hollow if clipped alone) |
| Mask volume | `volumes[]` role `vertebra_mask`, format `raw_u8_gzip` | **Solid bone fill** for cut faces / raymarch |

Volume descriptor fields: `dims` `[nx,ny,nz]`, `spacing_mm`, `origin_mm_lps`,
`direction_3x3`, `sha256` (**of uncompressed raw**), `byte_length`, `url`
(`/volumes/<id>.raw.gz`).

**Decode contract (required):**

1. `GET` the manifest `url` (usually `.raw.gz`).
2. Body is a **gzip file** — there is **no** `Content-Encoding` header.
3. `raw = gunzip(body)`; `sha256(raw)` must equal `descriptor.sha256`;
   `len(raw)` must equal `byte_length`.
4. Interpret `raw` as x-fastest uint8 occupancy (0=empty, 1=bone), shape
   `dims`. Same CT LPS mm frame as tools.
5. Keep mask volumes **visible when Cut is ON** — they provide the filled
   cross-section. Hiding them leaves only clipped STLs → hollow look.

`GET /health` reports `volume_count` and `mask_solid: "mask-solid ×N"`.

Selecting a vertebra on Windows exports **only that level**
(`scene_mode: "ISOLATED_VERTEBRA"`). Reload `/manifest.json` on `scene_version`
bumps.

| Windows action | STL opacity | Manifest |
|---|---|---|
| Focus / isolate | **1.0** | `xray_vision: false` |
| Enable **X-Ray** | **~0.28** | `xray_vision: true` |
| Clear focus / isolate | Full spine | `scene_mode: "FULL_SPINE"` |

### Cut plane (`/pose.json`)

```json
"cut_plane": {
  "enabled": true,
  "point_mm": [x, y, z],
  "normal_lps": [nx, ny, nz],
  "clip_anatomy": true,
  "clip_tools": false,
  "version": 1
}
```

- Windows-authoritative while `enabled: true`; republished on every `/pose.json`
  tick **and** as UDP `MSG_CUT_PLANE` alongside each `POSE` from the desktop
  CutController (no `scene_version` bump; `cut_plane.version` increments on move).
- Tools stay unclipped unless `clip_tools: true`.
- `enabled: false` or invalid → clear Windows clip; receiver may still use a
  **local** inspect cut plane that does not write back to Windows.
- Manifest advertises `cut_plane_supported: true` and capabilities
  `mask_solid_v1`, `cut_plane_v1`.

Desktop main 3D view uses the same idea via **`vtkClipClosedSurface`** (opaque
colored cut caps). XR must match that look with stencil caps — not open clips.

### Required: stencil-capped solid cuts (not hollow STL clip)

Plain mesh clipping always opens into empty interior (hollow “paper shell”).
Volume raymarch alone often fails to show a visible fill on XR. **Required path:**

1. Keep each vertebra as a **closed** STL under `LpsContent`.
2. When `cut_plane.enabled`, enable renderer local clipping against
   `point_mm` / `normal_lps` (same LPS frame as meshes).
3. For **each** clipped vertebra mesh, build a **stencil-cap** group
   (Three.js `ClippingStencil` / stencil buffer + plane fill, or equivalent
   Filament / Unity stencil-cap):
   - Draw back faces into the stencil buffer
   - Draw front faces clearing/updating stencil
   - Draw an opaque plane quad (bone / `color_rgba`) where stencil marks the
     interior → **filled cross-section**
4. Cap color = that vertebra’s `color_rgba` (slightly darker marrow tone is OK).
5. On `enabled: false` or plane clear, destroy/disable stencil groups and restore
   unclipped materials.

Do **not** ship “clip mesh only” without caps — that is the hollow bug.

### Web / XR layout

```text
SceneRoot (user orbit / pan / scale — local only)
  └── LpsContent
        ├── vertebra_<LEVEL>          ← STL + stencil-cap group when Cut ON
        ├── vertebra_<LEVEL>_mask     ← optional volume occupancy
        └── ToolRoot                  ← driven by /pose.json
```

Rules:

- **Solid fill comes from `volumes[]` masks** — gunzip, verify sha256, volume-
  render occupancy. Keep masks visible when Cut is ON.
- STL shells alone are hollow; use stencil caps only as a visual fallback if
  masks fail to load.
- Prefer corrected outward normals on STL shells.
- Apply **`color_rgba[3]` / `opacity`** for X-Ray on shells; mask fill stays
  opaque unless product policy says otherwise.
- Local AR gestures may move a **receiver-only** cut for inspection; when
  `pose.cut_plane.enabled` is true, Windows plane wins until disabled.
- `inspect_hint.inspect_is_local_only === true` → orbit/pan/scale stay local.
- Pivot on `focus_centroid_mm` / `focus_center_mm` for single-vertebra interact.

Interactive UDP v2 needs a native/Node sidecar. Pure browser clients use HTTP +
`/pose.json`; vertebra select, X-Ray, and cut plane are driven from Windows.

---

## 9. Verification checklist

1. Banner: “SECONDARY DISPLAY ONLY — NOT FOR SURGICAL NAVIGATION” always visible.
2. `GET /health` → 200 with matching Bearer token; 401 if token wrong.
3. Manifest lists anatomy + `tool_0`; with look-ahead on, also `tool_ext_0` or
   `tool_traj_0`, each with distinct `color_rgba`.
4. STL sha256 matches manifest; tip of `tool_*` meshes sits at local origin.
5. Poll `/pose.json`: when Windows tracking is live, tool follows tip; on facet
   loss / stale age, tool **disappears** within `stale_timeout_ms`.
6. Press tip +/- on Windows → `pose.scene_version` / `tool_mesh_sig` change
   within one export cycle; receiver reloads `tool_ext_0` (new sha256).
7. Surgical-orange tool body + green extension + blue traj match the desktop 2D/3D view.
8. Moving the web inspect root does not desync tool vs anatomy.
9. Focus a vertebra on Windows → manifest `scene_mode` is `ISOLATED_VERTEBRA`
   with a single `vertebra_isolated` mesh at opacity 1.0 **and** a matching
   `volumes[]` `vertebra_mask` entry; enable X-Ray → `xray_vision: true` and
   shell opacity ~0.28; tool still follows tip pose.
10. Reload scene, reconnect bridge, toggle **Cut: ON**, nudge Cut ± → each
    clipped vertebra shows an **opaque bone-colored cross-section** (stencil
    cap), not a hollow hole. Desktop shows the same capped cut
    (`vtkClipClosedSurface`). Disable Cut restores the full shell. No CT HU
    required.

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
