---
name: AR Cut Plane
overview: Sender-owned oblique cut plane streamed over the hologram bridge; receiver applies GPU clipping. Desktop segmented spine stays unclipped. Phase 1 clips anatomy STLs (current bridge has no CT volume).
todos:
  - id: wire-cut-plane
    content: Add cut_plane to pose JSON/UDP + validation + tests
    status: pending
  - id: sender-state-ui
    content: CutPlaneState + hologram UI controls; never clip desktop spine
    status: pending
  - id: bridge-publish
    content: Publish cut_plane every pose tick from HologramBridge
    status: pending
  - id: receiver-docs
    content: Document web GPU clip apply/clear rules in ar_web_receiver_connection.md
    status: pending
isProject: false
---

# AR Cut Plane (Sender + Receiver)

## Constraint (current bridge)

[`hologram_bridge.py`](app/core/streaming/hologram_bridge.py) serves STL + `/pose.json` only — **no CT volume**. Phase 1 therefore clips **anatomy STL meshes** on the receiver. CT-volume clip stays a later phase if volume streaming is added.

Desktop rule stays fixed: the plane **never** clips the segmented spine actor in MultiViewer / Focus dock.

## Architecture

```mermaid
flowchart LR
  subgraph windows [Windows Sender]
    UI[CutPlaneControls]
    Ctrl[HologramRemoteController]
    Bridge[HologramBridge]
    UI --> Ctrl --> Bridge
    Spine[SegmentedSpine3D]
    UI -.->|"do not clip"| Spine
  end
  subgraph wire [Wire]
    Pose["/pose.json cut_plane"]
  end
  subgraph web [Web Receiver]
    Poll[PosePoller]
    Clip[GPUClipPlanes]
    Mesh[AnatomySTL]
    Poll --> Clip --> Mesh
    Tool[ToolMeshes]
    Poll --> Tool
  end
  Bridge --> Pose --> Poll
```

## Wire contract (additive)

Add optional `cut_plane` on every `/pose.json` body (and matching UDP pose field if native clients exist):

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

Rules:
- LPS mm, unit normal, finite values only
- `enabled: false` → receiver removes clip planes
- Default: clip anatomy roles (`vertebra_*`), **not** `role==="tool"`
- Fail-closed: invalid/missing → treat as disabled
- Hot path: update via pose poll (~30–60 Hz); do **not** bump `scene_version` for plane motion

Optional slow metadata on manifest: `"cut_plane_supported": true` so old receivers ignore the feature safely.

## Sender (Windows)

1. **State** — small `CutPlaneState` (enabled, point, normal, clip flags) owned by [`HologramRemoteController`](app/ui/hologram_remote_controller.py) or bridge runtime; pushed into pose publish path in [`hologram_bridge.py`](app/core/streaming/hologram_bridge.py).
2. **Default pose** — when enabling with no user pose yet: use active vertebra `focus_centroid_mm` (or scene center) + Superior axis of focus local frame (fallback `[0,0,1]` LPS).
3. **UI** — compact hologram/settings controls: Enable, Nudge point (± along normal), Tilt (yaw/pitch of normal), Reset. Long-press friendly like tip +/-. No VTK `Clip` / `PlaneWidget` on the segmented spine.
4. **Desktop preview (optional, non-destructive)** — translucent plane actor in 3D for operator feedback only; opacity overlay, **zero** mesh cut of spine.
5. **Sync** — `publish_pose` / `_pose_json_extras` include `cut_plane`; debounce UI → state, but publish every pose tick when enabled.
6. **Tests** — unit tests for normalization, enable/disable, pose JSON shape, and “spine actors never receive clip planes.”

## Receiver (Web AR)

Document in [`docs/ar_web_receiver_connection.md`](docs/ar_web_receiver_connection.md):

1. Read `pose.cut_plane` each poll.
2. If `enabled`, set one GPU clip plane on anatomy mesh materials/nodes: plane through `point_mm` with `normal_lps` (after same LPS→engine basis as tools).
3. If `!enabled` or stale/fail-closed pose → clear clip planes.
4. Tools stay unclipped unless `clip_tools: true`.
5. Local orbit/pan remains local-only; plane is **Windows-authoritative** (receiver does not send plane edits back in phase 1).
6. Verification checklist item: toggle Enable on Windows → AR mesh halves update within one pose period; disable restores full mesh; spine on desktop remains intact.

## Explicit non-goals (phase 1)

- No CT/NRRD volume streaming
- No clipping of desktop segmented spine
- No receiver→Windows plane edit UDP
- No change to “solid STL” pipeline beyond documenting opaque materials + closed mesh (already `exposed_only=False`)

## Implementation order

1. Protocol + pose serialization + tests  
2. Controller state + Settings/Hologram UI (no spine clip)  
3. Optional desktop plane-preview actor  
4. Web MD contract + checklist  
5. Smoke against bridge with isolated vertebra scene
