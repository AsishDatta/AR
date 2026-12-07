Here’s the split between **what the platform gives you** and **what HoloView actually uses**.

## What XREAL / WebXR provides

HoloView asks for WebXR **`hand-tracking`** in [`src/main.js`](src/main.js). That does **not** give named product gestures like “pinch” as APIs. It gives:

| Platform input | What you get |
|---|---|
| Hand tracking | Per-frame joint poses (`wrist`, finger tips, metacarpals, etc.) |
| Handedness | Left / right hand |
| Controllers (fallback) | Grip pose + trigger button |

Pinch gestures are **app logic** on top of those joints in [`src/xr/manipulator.js`](src/xr/manipulator.js).

---

## Gestures HoloView uses (XR)

All XR gestures only work when the hand is **within 200 mm** of the 3D model surface.

| Gesture | How it’s detected | Action |
|---|---|---|
| **Right-hand pinch** | Index tip ↔ thumb tip (enter / exit hysteresis), held ~160 ms or moved | **Pan** model |
| **Left-hand pinch + move** | Same pinch on left hand, then move | **Rotate** (yaw + pitch) |
| **Left-hand pinch + hold still** | Left pinch nearly still ~0.65 s | **Auto-rotate** |
| **Controller trigger** | Same left/right split as hands | Left = rotate · right = pan |

Cut plane is controlled from the desktop/HUD Cut buttons (or Windows sender pose), not by an AR hand slider.

---

## Short mental model

```text
XREAL / WebXR  →  hand joints + optional controller
HoloView       →  right pinch = pan
                  left pinch  = rotate (+ hold = auto-rotate)
                  only within 200 mm of the model
```
