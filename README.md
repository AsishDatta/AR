# HoloView WebXR

Standalone WebXR viewer for **XREAL Aura / glasses** (and desktop preview).  
Separate from the Flutter/Kotlin Living app — reuses its **GLB assets** and optional **Windows hologram bridge STL** contract.

## What you get

- Immersive **AR** (passthrough) when the browser supports `immersive-ar`
- **Pan** / **Rotate** modes (single-axis rotate lock)
- **Hand pinch** grab (WebXR hand-tracking) + controller trigger fallback
- Desktop pointer drag for local testing
- Load **Duck / Helmet** GLBs copied from Living app
- Open local **STL / GLB**
- Optional **bridge** load: full spine from the Windows hologram service, plus a **selected vertebra** beside it (Living-app SPINE_PLUS_FOCUS dual view)

## Quick start

```bash
cd "c:\Users\asish\Desktop\vision innovation\HoloView-WebXR"
npm install
npm run dev
```

Vite serves **HTTPS** (required by WebXR). Open the printed URL on the headset browser (same LAN), accept the cert warning, tap **Enter AR**.

### Desktop

- Drag on the model to pan/rotate
- Switch modes with **Pan** / **Rotate**
- **Close** ends an XR session

### On XREAL

1. Connect glasses / Aura browser with WebXR
2. Open `https://<your-pc-ip>:5173`
3. **Enter AR** → pinch near the model to grab
4. Use HUD **Pan** / **Rotate** / **Close**

## Assets from Living app

Already copied into `public/models/`:

| File | Source |
|------|--------|
| `duck.glb` | Living app XR assets |
| `helmet.glb` | Living app XR assets |

Bridge mesh (Living hologram Windows service, default port **8765**):

```
Authorization: Bearer <pairing_token>
GET /manifest.json
GET /meshes/<id>.stl
```

Enter host as `192.168.x.x` or `192.168.x.x:8765` in the HUD.

The page is HTTPS (WebXR). The bridge is plain HTTP and does not send CORS headers — the Living Android client calls it with `HttpURLConnection`, which a browser cannot do. **Load bridge** therefore asks this Vite server (`/api/bridge`) to fetch the manifest and STL meshes, then places them with the same LPS → AR millimetre transform as the Living app.

**Spine + selected vertebra:** after a bridge load, the HUD **Vertebra** list is filled from `available_levels` / mesh levels. The full spine stays on the left; the chosen level is cloned ~0.42 m to the side (no re-fetch). Selection is local to the headset — browsers cannot send the bridge’s UDP `SELECT_LEVEL`.

**Live tool pose:** the bridge streams tip pose on **UDP** (default 8766). Browsers cannot open raw UDP, so Vite relays it over WebSocket (`/api/bridge-pose`): Node sends `HELLO`, receives `POSE`, and the page places the tip-centered tool with the same LPS→AR math as the Living app. Restart `npm run dev` after pulling so the HTTP proxy and pose relay are running. Open firewall UDP 8766 on the bridge PC if needed.

## Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | HTTPS Vite dev server |
| `npm run build` | Production build → `dist/` |
| `npm run preview` | HTTPS preview of `dist/` |

## Stack

- Vite + `@vitejs/plugin-basic-ssl`
- Three.js WebXR (`renderer.xr`, hand joints / controllers)

## Related

- Living app (Flutter + Aura Kotlin SceneCore): sibling folder `Living app`
- Local Three.js sandbox in Living app: `tools/xr_sandbox` (non-WebXR preview)
