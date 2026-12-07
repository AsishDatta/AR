---
name: AR Cut Plane
overview: Stream closed per-vertebra STLs from segmented SpineSurface (never CT). Sender-owned cut plane in /pose.json; receiver GPU-clips anatomy STLs only. Desktop segmented spine stays unclipped.
todos:
  - id: harden-spine-export
    content: Require SpineSurface for anatomy; block CT iso/volume fallback when segmented spine exists; keep exposed_only=False per-level STLs
    status: pending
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
    content: Document solid per-level STL load + GPU cut-plane clip rules in ar_web_receiver_connection.md
    status: pending
isProject: false
---

# AR Solid Segmented Spine + Cut Plane

## Core rule

**Send closed per-vertebra STLs from segmented `SpineSurface` — never the CT volume.** The receiver cannot segment CT in 3D; Windows segments once, then streams anatomy as separate solid meshes.

```text
TotalSeg masks → SpineSurface (labeled verts)
              → select_levels(level, exposed_only=False)  # full closed shell
              → one STL per level  (role: vertebra_level / vertebra_isolated)
              → HTTP /meshes/*.stl + manifest
```

CT iso-surface / volume flying-edges is **only** a last-resort fallback when `_spine_surface_data` is missing. That path looks thin/unsegmented and must not silently replace a real segmented spine.

Desktop rule: the cut plane **never** clips the segmented spine actor in MultiViewer / Focus dock. Clipping is receiver-only on streamed STLs.

## What “solid segmented” means

| Goal | How |
|---|---|
| Solid look | Closed cortical shell (`exposed_only=False`), opaque materials on receiver |
| Segmented | Separate mesh per level (`vertebra_L3`, …) with `level` + `role` |
| Same frame as tools | Geometry stays **CT LPS mm** — no extra AR warp |
| Cut view | GPU clip plane on those STLs (not desktop spine clip) |

A filled voxel volume is unnecessary for AR; a closed triangle shell with opaque shading reads as solid bone.

## Architecture

```mermaid
flowchart TB
  subgraph sender [Windows Sender]
    Seg[SpineSurface_labeled]
    Export[mesh_exporter_per_level_STL]
    CutUI[CutPlaneControls]
    Ctrl[HologramRemoteController]
    Bridge[HologramBridge]
    DeskSpine[DesktopSegmentedSpine]
    Seg --> Export --> Bridge
    CutUI --> Ctrl --> Bridge
    CutUI -.->|"preview only never clip"| DeskSpine
  end
  subgraph wire [Wire]
    Meshes["/meshes/vertebra_*.stl"]
    Manifest["/manifest.json"]
    Pose["/pose.json cut_plane"]
  end
  subgraph recv [Web Receiver]
    SpineRoot[SpineRoot_per_level_nodes]
    Clip[GPUClipPlanes]
    ToolRoot[ToolRoot_pose_driven]
    Meshes --> SpineRoot
    Manifest --> SpineRoot
    Pose --> Clip
    Clip --> SpineRoot
    Pose --> ToolRoot
  end
  Bridge --> Meshes
  Bridge --> Manifest
  Bridge --> Pose
```

## Part A — Harden anatomy export (sender)

Files: [`mesh_exporter.py`](app/core/streaming/mesh_exporter.py), [`spine_scene_builder.py`](app/core/streaming/spine_scene_builder.py)

1. **Require** `viewer._spine_surface_data` → `SpineSurfaceRef` for anatomy export when spine modes are active.
2. If segmented spine **exists**, export **only** per-level meshes via `select_levels(..., exposed_only=False)` / `partition_all_levels` — roles `vertebra_level` or `vertebra_isolated`.
3. **Do not** fall through to CT iso actors / volume flying-edges while a segmented spine is present (today the exporter can still snapshot iso/volume after spine path — harden that gate).
4. If spine is **missing**: fail closed for vertebra AR scenes (empty anatomy + log/warn) rather than silently shipping CT iso as if it were segmented spine. CT iso remains allowed only as explicit non-spine patient-surface fallback when no spine ref exists and product still wants a generic surface.
5. Keep LPS mm, one mesh id per level (`vertebra_<LEVEL>`), manifest fields: `available_levels`, `active_level`, `scene_mode`, per-mesh `color_rgba` / `opacity`.
6. Optional polish (same export worker): fill small holes + recompute normals before STL so clipped shells don’t look paper-thin.
7. Tests: with fake `SpineSurface`, assert no `patient_surface` / volume iso descriptors; with spine absent + isolate mode, assert fail-closed / no fake vertebra roles from CT.

## Part B — Cut plane wire contract

Add optional `cut_plane` on every `/pose.json` (and UDP pose if applicable):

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
- LPS mm, unit normal, finite only
- `enabled: false` → receiver clears clip planes
- Default: clip `vertebra_*` roles only; tools unclipped
- Fail-closed on invalid/missing
- Hot path via pose poll; **do not** bump `scene_version` for plane motion
- Manifest flag: `cut_plane_supported: true`

## Part C — Sender cut-plane control

1. `CutPlaneState` owned by [`HologramRemoteController`](app/ui/hologram_remote_controller.py); published from [`hologram_bridge.py`](app/core/streaming/hologram_bridge.py) every pose tick.
2. Default enable pose: active/focus `focus_centroid_mm` + Superior column of focus local frame (fallback `[0,0,1]` LPS).
3. UI: Enable, nudge along normal, tilt normal, Reset — hologram/settings panel. Long-press friendly.
4. Optional translucent plane **preview** actor on desktop only — never VTK clip the segmented spine.
5. Tests: normalization, JSON shape, spine actors never get clip planes.

## Part D — Receiver rules (docs + contract)

Update [`docs/ar_web_receiver_connection.md`](docs/ar_web_receiver_connection.md):

1. Load every `vertebra_*` STL as its own node under a **spine root** (not under tool pose).
2. Opaque materials by default (`opacity` from manifest; X-Ray may lower focus opacity).
3. Double-sided or corrected normals so shells don’t vanish from one angle.
4. Apply `pose.cut_plane` GPU clip **only** to anatomy roles; tools stay unclipped unless `clip_tools`.
5. Windows-authoritative plane in phase 1 (no receiver→Windows plane edits).
6. Checklist: segmented levels appear as separate solid meshes; CT iso not used when spine present; Enable cut → anatomy halves update within one pose period; desktop spine intact.

## Explicit non-goals

- No CT/NRRD volume streaming to AR
- No web-side CT segmentation
- No fused single “whole spine surface” as the selectable anatomy path
- No `exposed_only=True` for AR export
- No clipping of desktop segmented spine
- No receiver→Windows cut-plane UDP in phase 1

## Implementation order

1. Harden SpineSurface-only anatomy export + tests  
2. Cut-plane protocol + pose serialization + tests  
3. Controller state + hologram UI (no spine clip)  
4. Optional desktop plane-preview actor  
5. Web MD: solid per-level STL + cut-plane clip contract + checklist  
6. Smoke: isolate/focus vertebra scene on bridge
