---
name: AR Cut Plane
overview: Stream per-vertebra TotalSeg mask volumes (solid fill) plus optional closed STL shells. Sender-owned cut plane in /pose.json; receiver volume-renders masks and GPU-clips them. No raw CT HU. Desktop segmented spine stays unclipped.
todos:
  - id: mask-volume-export
    content: Export per-level cropped TotalSeg label volumes (binary/uint8) + manifest descriptors; LPS origin/spacing/direction
    status: pending
  - id: harden-spine-export
    content: Keep closed per-level STL shells from SpineSurface; block CT-iso as fake segmented anatomy
    status: pending
  - id: wire-cut-plane
    content: Add cut_plane to pose JSON/UDP + validation + tests
    status: pending
  - id: sender-state-ui
    content: CutPlaneState + hologram UI controls; never clip desktop spine
    status: pending
  - id: bridge-publish
    content: Publish cut_plane every pose tick; serve /volumes/<id> alongside meshes
    status: pending
  - id: receiver-docs
    content: Document mask-solid volume render + STL shell + cut-plane clip rules in ar_web_receiver_connection.md
    status: pending
isProject: false
---

# AR Mask-Solid Vertebrae + Cut Plane

## Decision

**Option 1 — mask-solid.** STL shells alone cannot show interior. Stream each vertebra’s **TotalSeg label block** as a small cropped volume. The receiver volume-renders that mask as **solid filled bone** (uniform interior, no CT HU). Cut plane clips those volumes so the cut face looks solid.

No raw CT/NRRD HU streaming. Desktop segmented spine is never clipped.

## Why STL is not enough

| Representation | Outside look | Cut face |
|---|---|---|
| Closed STL shell | Solid-looking cortex | Hollow / empty |
| **Per-level mask volume** | Solid bone fill | Solid filled cross-section |
| CT HU volume | Real trabeculae | Real scan insides (out of scope) |

## Data pipeline

```text
TotalSeg per-vertebra masks
  → crop tight bbox (+ small pad) in CT LPS
  → uint8 occupancy volume per level  (1 = bone, 0 = empty)
  → HTTP /volumes/vertebra_<LEVEL>.raw.gz  (+ spacing/origin in manifest)
  → optional companion closed STL shell (role vertebra_level / vertebra_isolated)
       from SpineSurface select_levels(..., exposed_only=False)

Tools remain tip-centered STLs + /pose.json (unchanged).
```

## Architecture

```mermaid
flowchart TB
  subgraph sender [Windows Sender]
    Masks[TotalSeg_per_level_masks]
    Surf[SpineSurface_STL_shells]
    CutUI[CutPlaneControls]
    Bridge[HologramBridge]
    DeskSpine[DesktopSegmentedSpine]
    Masks --> Bridge
    Surf --> Bridge
    CutUI --> Bridge
    CutUI -.->|"preview never clip"| DeskSpine
  end
  subgraph wire [Wire]
    Vols["/volumes/vertebra_*.raw.gz"]
    Meshes["/meshes/vertebra_*.stl"]
    Manifest["/manifest.json"]
    Pose["/pose.json cut_plane"]
  end
  subgraph recv [Web Receiver]
    VolNode[MaskVolumeRender_solid]
    Shell[OptionalSTLShell]
    Clip[GPUClipPlanes]
    ToolRoot[ToolRoot]
    Vols --> VolNode
    Meshes --> Shell
    Pose --> Clip
    Clip --> VolNode
    Clip --> Shell
    Pose --> ToolRoot
  end
  Bridge --> Vols
  Bridge --> Meshes
  Bridge --> Manifest
  Bridge --> Pose
```

## Part A — Per-level mask volume export (sender)

New export path next to [`mesh_exporter.py`](app/core/streaming/mesh_exporter.py) (or sibling `volume_exporter.py`):

1. Source: TotalSeg / vertebra masks already used to build `SpineSurface` (see [`totalseg_vertebrae.py`](app/core/Registration/totalseg_vertebrae.py), [`vertebra_target.py`](app/core/Registration/vertebra_target.py)). Persist or re-read per-level masks with the patient session so AR export does not require re-running TotalSeg.
2. For each exported level (full spine, isolate, or focus):
   - Build binary occupancy from that level’s mask
   - Crop to bbox + pad (e.g. 2–4 voxels)
   - Write compressed raw (`uint8`) or `.nii.gz`-like payload
3. Manifest volume descriptor (additive), e.g.:

```json
{
  "id": "vertebra_L4_mask",
  "role": "vertebra_mask",
  "level": "L4",
  "format": "raw_u8_gzip",
  "url": "/volumes/vertebra_L4_mask.raw.gz",
  "dims": [nx, ny, nz],
  "spacing_mm": [sx, sy, sz],
  "origin_mm_lps": [ox, oy, oz],
  "direction_3x3": [[1,0,0],[0,1,0],[0,0,1]],
  "sha256": "..."
}
```

4. Same LPS frame as tools/STLs. Fail closed if mask missing for a level that has no SpineSurface fallback story.
5. Keep companion **closed STL** per level for silhouette / opaque cortex when volume raymarch is heavy; STL is optional visual shell, **not** the solid fill.
6. Harden: never present CT iso-surface as segmented vertebra anatomy when SpineSurface/masks exist.
7. Tests: dims/origin/spacing finite; only requested levels; sha256 stable; no HU scalars in payload.

## Part B — Cut plane wire contract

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
- Default clip targets: `vertebra_mask` volumes (+ optional STL shells); tools unclipped
- Pose-hot path; do not bump `scene_version` for plane motion
- Manifest: `cut_plane_supported: true`

## Part C — Sender cut-plane control

1. `CutPlaneState` in [`HologramRemoteController`](app/ui/hologram_remote_controller.py); publish from [`hologram_bridge.py`](app/core/streaming/hologram_bridge.py) every pose tick.
2. Default: focus/isolate centroid + Superior axis (fallback `[0,0,1]` LPS).
3. UI: Enable, nudge along normal, tilt, Reset — hologram/settings. Long-press friendly.
4. Desktop preview plane actor only — **never** VTK-clip segmented spine.
5. Bridge serves `GET /volumes/<id>...` with same Bearer auth as meshes.

## Part D — Receiver rules

Document in [`docs/ar_web_receiver_connection.md`](docs/ar_web_receiver_connection.md):

1. For each `role: vertebra_mask`, create a volume node (raymarch / texture3D isosurface of occupancy).
2. Shade as opaque bone fill (single material color from companion mesh or fixed bone tint).
3. Apply `pose.cut_plane` as a GPU clip / ray truncate so the cut face is a solid mask cross-section.
4. Optional STL shell: same clip; do not use STL alone for “solid inside.”
5. Tools: pose-driven, unclipped by default.
6. Windows-authoritative plane (phase 1).
7. Checklist: isolate L4 → mask volume present; enable cut → solid filled face; disable → full vertebra; desktop spine uncut; no CT HU required.

## Explicit non-goals

- No raw CT HU / full NRRD streaming
- No web-side TotalSeg / CT segmentation
- No claiming closed STL alone is solid-filled
- No clipping desktop segmented spine
- No receiver→Windows cut-plane edits in phase 1

## Implementation order

1. Persist/access per-level TotalSeg masks for export  
2. Mask volume export + `/volumes` HTTP + manifest fields + tests  
3. Harden STL path (closed shells; no CT-iso-as-vertebra)  
4. Cut-plane protocol + pose publish + tests  
5. Sender UI + optional desktop plane preview  
6. Web MD: mask-solid render + cut clip contract + checklist  
7. Smoke: isolated vertebra mask + cut plane on bridge
