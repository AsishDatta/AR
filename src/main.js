import * as THREE from "three";
import { VRButton } from "three/addons/webxr/VRButton.js";
import { XRButton } from "three/addons/webxr/XRButton.js";
import {
  createDemoMesh,
  loadFromUrl,
  loadFromFile,
  loadFromBridge,
  syncBridgeTools,
  getBridgeFocusLevel,
  getBridgeFocusLevels,
  setBridgeFocusLevel,
} from "./loaders/modelLoader.js";
import { getBridgeRelayOrigin, pageNeedsPublicRelay, parseBridgeHost, rememberBridgeRelay } from "./bridge/contract.js";
import { PoseStream, applyToolPose } from "./bridge/poseStream.js";
import { applyCutPlane, clearCutPlane, refreshCutPlaneWorld } from "./bridge/cutPlane.js";
import { createOriginGizmo } from "./ui/gizmo.js";
import { Manipulator } from "./xr/manipulator.js";

const statusEl = document.getElementById("status");
const btnAr = document.getElementById("btn-ar");
const btnStopSpin = document.getElementById("btn-stop-spin");
const btnClose = document.getElementById("btn-close");
const modelSelect = document.getElementById("model-select");
const fileInput = document.getElementById("file-input");
const bridgeHost = document.getElementById("bridge-host");
const bridgeToken = document.getElementById("bridge-token");
const bridgeRelay = document.getElementById("bridge-relay");
const relayRow = document.getElementById("relay-row");
const btnBridge = document.getElementById("btn-bridge");

if (relayRow) relayRow.hidden = !pageNeedsPublicRelay();
if (bridgeRelay && pageNeedsPublicRelay()) {
  const existing = getBridgeRelayOrigin();
  if (existing) bridgeRelay.value = existing;
  const origin = rememberBridgeRelay(bridgeRelay.value);
  if (origin) bridgeRelay.value = origin;
  bridgeRelay.addEventListener("change", () => {
    const next = rememberBridgeRelay(bridgeRelay.value);
    if (next) bridgeRelay.value = next;
  });
}
const levelRow = document.getElementById("level-row");
const levelSelect = document.getElementById("level-select");
const cutRow = document.getElementById("cut-row");
const btnCutToggle = document.getElementById("btn-cut-toggle");
const btnCutMinus = document.getElementById("btn-cut-minus");
const btnCutPlus = document.getElementById("btn-cut-plus");
const btnCutReset = document.getElementById("btn-cut-reset");
const canvasHost = document.getElementById("canvas-host");

let modelAnchor = null;
let manipulator = null;
let lastFrameTime = performance.now();
let bridgeModelRoot = null;
let toolResyncBusy = false;
let sceneResyncBusy = false;
let lastPoseSceneVersion = -1;
let lastPoseToolMeshSig = "";
/**
 * Cut HUD owns on/off. Windows /pose.json only supplies plane pose while the
 * button is ON (does not force the button back on).
 */
let lastCutPlaneWire = null;
/** Explicit user/HUD intent — pose poll must not override an OFF click. */
let cutUserEnabled = false;
/** Host/token used for the current bridge connection (scene_version full reload). */
let bridgeConnect = null;

/**
 * Tip +/- is detected on the /pose.json poll (tool_mesh_sig),
 * then tool STLs are re-fetched by sha256 — ar_web_receiver_connection §3.
 */
function scheduleToolResync(pose, reason) {
  const root = bridgeModelRoot;
  const data = root?.userData?.bridge;
  if (!root || !data?.toolRoot || toolResyncBusy || sceneResyncBusy) return;
  toolResyncBusy = true;
  applyToolPose(data.toolRoot, null, data.sceneCenter, data.manifest.lpsToAr);
  const sig = pose?.toolMeshSig != null ? String(pose.toolMeshSig) : data.toolMeshSig;
  syncBridgeTools(root, { onProgress: setStatus, toolMeshSig: sig, force: true })
    .then((changed) => {
      if (!bridgeModelRoot || bridgeModelRoot !== root) return;
      if (pose?.toolMeshSig != null) lastPoseToolMeshSig = String(pose.toolMeshSig);
      // Re-apply cut only if the HUD still has Cut ON.
      if (cutUserEnabled) {
        if (pose?.cutPlane?.enabled) applyCutPlane(root, pose.cutPlane);
        else if (lastCutPlaneWire?.enabled) applyCutPlane(root, wireToCutPlane(lastCutPlaneWire));
      } else {
        clearCutPlane(root);
      }
      const base = root.userData.status || "Bridge live";
      setStatus(`${base} · pose: live`);
      if (changed) console.info(`[bridge] tool meshes refreshed (${reason})`);
    })
    .catch((err) => {
      console.error(err);
      if (bridgeModelRoot === root) setStatus(`Tool refresh failed: ${err.message || err}`);
    })
    .finally(() => {
      toolResyncBusy = false;
    });
}

/**
 * Isolate / full-spine / X-Ray bump scene_version and rewrite anatomy + volumes.
 * Reload the whole bridge scene (not just tools).
 */
function scheduleSceneResync(pose, reason) {
  if (!bridgeConnect || sceneResyncBusy) return;
  const { hostText, token, host, port } = bridgeConnect;
  sceneResyncBusy = true;
  toolResyncBusy = true;
  setStatus(`Scene changed (${reason}) — reloading…`);
  loadFromBridge(hostText, token, { onProgress: setStatus })
    .then((root) => {
      replaceModel(root);
      bridgeModelRoot = root;
      if (Number.isFinite(pose?.sceneVersion)) lastPoseSceneVersion = pose.sceneVersion;
      if (pose?.toolMeshSig != null) lastPoseToolMeshSig = String(pose.toolMeshSig);
      else lastPoseToolMeshSig = root.userData?.bridge?.toolMeshSig || "";
      if (cutUserEnabled) {
        if (pose?.cutPlane?.enabled) {
          lastCutPlaneWire = cutPlaneToWire(pose.cutPlane, root.userData.bridge);
          applyCutPlane(root, pose.cutPlane);
        } else if (lastCutPlaneWire) {
          lastCutPlaneWire = { ...lastCutPlaneWire, enabled: true };
          applyCutPlane(root, wireToCutPlane(lastCutPlaneWire));
        }
        syncCutHud(lastCutPlaneWire || { enabled: true });
      } else {
        clearCutPlane(root);
        syncCutHud(cutPlaneToWire(null, root.userData.bridge));
      }
      if (root.userData.status) setStatus(`${root.userData.status} · pose: live`);
      const bridge = root.userData.bridge;
      if (bridge?.toolRoot || bridge?.spineRoot) {
        poseStream.connect({
          host,
          port: bridge.port || port,
          udpPort: bridge.udpPort || 8766,
          token,
        });
      }
      console.info(`[bridge] full scene refreshed (${reason})`);
    })
    .catch((err) => {
      console.error(err);
      setStatus(`Scene refresh failed: ${err.message || err}`);
    })
    .finally(() => {
      sceneResyncBusy = false;
      toolResyncBusy = false;
    });
}

function poseReloadKind(pose, data) {
  if (!pose) return null;
  const ver = pose.sceneVersion;
  const sig = pose.toolMeshSig != null ? String(pose.toolMeshSig) : "";
  if (lastPoseSceneVersion < 0) {
    lastPoseSceneVersion = Number.isFinite(ver) ? ver : data.manifest.sceneVersion;
    lastPoseToolMeshSig = sig;
    if (Number.isFinite(ver) && ver !== data.manifest.sceneVersion) return "scene";
    if (sig && sig !== data.toolMeshSig) return "tools";
    return null;
  }
  if (Number.isFinite(ver) && ver !== lastPoseSceneVersion) return "scene";
  if (sig !== lastPoseToolMeshSig) return "tools";
  return null;
}

const poseStream = new PoseStream({
  onPose: (pose) => {
    const data = bridgeModelRoot?.userData?.bridge;
    if (!data?.toolRoot) return;
    // HUD owns Cut ON/OFF. Pose only updates plane geometry while HUD is ON.
    if (cutUserEnabled) {
      if (pose?.cutPlane?.enabled) {
        lastCutPlaneWire = cutPlaneToWire(pose.cutPlane, data);
        applyCutPlane(bridgeModelRoot, pose.cutPlane);
      } else if (lastCutPlaneWire?.enabled) {
        applyCutPlane(bridgeModelRoot, wireToCutPlane(lastCutPlaneWire));
      } else {
        const wire = cutPlaneToWire(null, data);
        wire.enabled = true;
        lastCutPlaneWire = wire;
        applyCutPlane(bridgeModelRoot, wireToCutPlane(wire));
      }
      syncCutHud(lastCutPlaneWire);
    } else {
      if (bridgeModelRoot.userData?.bridge?.cutEnabled) clearCutPlane(bridgeModelRoot);
      if (lastCutPlaneWire?.enabled) {
        lastCutPlaneWire = { ...lastCutPlaneWire, enabled: false };
      }
      syncCutHud(lastCutPlaneWire || cutPlaneToWire(null, data));
    }
    const reload = poseReloadKind(pose, data);
    if (reload === "scene") {
      scheduleSceneResync(pose, `v${pose.sceneVersion}`);
      return;
    }
    if (reload === "tools") {
      scheduleToolResync(pose, `sig=${pose.toolMeshSig || ""}`);
      return;
    }
    applyToolPose(data.toolRoot, pose, data.sceneCenter, data.manifest.lpsToAr);
  },
  onStatus: (state, message) => {
    if (!bridgeModelRoot) return;
    if (state === "stale" || state === "error" || state === "closed") {
      clearCutPlane(bridgeModelRoot);
    }
    const base = bridgeModelRoot.userData.status?.replace(/\s·\spose:.*$/, "") || "Bridge live";
    if (state === "live") {
      setStatus(`${base} · pose: live`);
    } else if (state === "stale") {
      setStatus(`${base} · pose: stale`);
    } else if (state === "error") {
      setStatus(`${base} · pose: ${message || "error"}`);
    } else if (state === "connecting") {
      setStatus(`${base} · pose: connecting…`);
    }
  },
});

function cutPlaneToWire(cp, data) {
  const center = Array.isArray(data?.sceneCenter) ? data.sceneCenter.slice() : [0, 0, 0];
  if (!cp || !cp.enabled) {
    return {
      enabled: false,
      point_mm: center,
      normal_lps: [0, 0, 1],
      clip_anatomy: true,
      clip_tools: false,
      version: 1,
    };
  }
  return {
    enabled: true,
    point_mm: cp.pointMm.slice(),
    normal_lps: cp.normalLps.slice(),
    clip_anatomy: cp.clipAnatomy !== false,
    clip_tools: !!cp.clipTools,
    version: cp.version || 1,
  };
}

function wireToCutPlane(wire) {
  if (!wire?.enabled) return { enabled: false };
  return {
    enabled: true,
    pointMm: wire.point_mm.slice(),
    normalLps: wire.normal_lps.slice(),
    clipAnatomy: wire.clip_anatomy !== false,
    clipTools: !!wire.clip_tools,
    version: wire.version || 1,
  };
}

function syncCutHud(wire) {
  if (!cutRow || !btnCutToggle) return;
  cutRow.hidden = !bridgeModelRoot;
  const on = !!wire?.enabled;
  btnCutToggle.textContent = on ? "Cut: ON" : "Cut: OFF";
  btnCutToggle.classList.toggle("active", on);
}

function applyLocalCut(wire) {
  if (!bridgeModelRoot) return;
  cutUserEnabled = !!wire?.enabled;
  lastCutPlaneWire = wire;
  syncCutHud(wire);
  if (wire?.enabled) applyCutPlane(bridgeModelRoot, wireToCutPlane(wire));
  else clearCutPlane(bridgeModelRoot);
}

function stopPoseStream() {
  poseStream.disconnect();
  toolResyncBusy = false;
  sceneResyncBusy = false;
  lastPoseSceneVersion = -1;
  lastPoseToolMeshSig = "";
  lastCutPlaneWire = null;
  cutUserEnabled = false;
  if (bridgeModelRoot) clearCutPlane(bridgeModelRoot);
  if (cutRow) cutRow.hidden = true;
}

function setStatus(msg) {
  statusEl.textContent = msg;
  if (btnStopSpin) btnStopSpin.hidden = !(manipulator && manipulator.autoRotate);
}

function clearLevelSelect() {
  stopPoseStream();
  bridgeModelRoot = null;
  bridgeConnect = null;
  if (cutRow) cutRow.hidden = true;
  if (!levelSelect || !levelRow) return;
  levelSelect.innerHTML = "";
  levelRow.hidden = true;
}

function syncLevelSelect(root) {
  const levels = getBridgeFocusLevels(root);
  if (!root?.userData?.bridge) {
    clearLevelSelect();
    return;
  }
  bridgeModelRoot = root;
  if (cutRow) cutRow.hidden = false;
  if (!levelSelect || !levelRow || !levels.length) {
    if (levelRow) levelRow.hidden = true;
    return;
  }
  levelSelect.innerHTML = "";
  for (const level of levels) {
    const opt = document.createElement("option");
    opt.value = level;
    opt.textContent = level;
    levelSelect.appendChild(opt);
  }
  const current = getBridgeFocusLevel(root);
  levelSelect.value = current && levels.includes(current) ? current : levels[0];
  levelRow.hidden = false;
}

// --- Scene ---
const scene = new THREE.Scene();
scene.background = null; // passthrough-friendly when AR is available

const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.01, 50);
camera.position.set(0, 1.4, 0.8);

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  alpha: true,
  stencil: true,
  powerPreference: "high-performance",
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
renderer.localClippingEnabled = true;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
canvasHost.appendChild(renderer.domElement);

const hemi = new THREE.HemisphereLight(0xffffff, 0x334455, 1.1);
scene.add(hemi);
const dir = new THREE.DirectionalLight(0xffffff, 1.2);
dir.position.set(2, 4, 2);
scene.add(dir);

const room = new THREE.Group();
room.name = "room";
scene.add(room);

// Floor grid only for desktop preview (hidden in AR when possible)
const grid = new THREE.GridHelper(4, 20, 0x3a5068, 0x1c2a38);
grid.position.y = 0;
room.add(grid);

const content = new THREE.Group();
content.name = "content";
content.position.set(0, 1.2, -0.55);
scene.add(content);

const gizmo = createOriginGizmo(0.16);
content.add(gizmo);

function replaceModel(root) {
  if (modelAnchor) {
    content.remove(modelAnchor);
    modelAnchor.traverse((c) => {
      if (c.geometry) c.geometry.dispose?.();
      if (c.material) {
        if (Array.isArray(c.material)) c.material.forEach((m) => m.dispose?.());
        else c.material.dispose?.();
      }
    });
  }
  clearLevelSelect();
  modelAnchor = new THREE.Group();
  modelAnchor.name = "modelAnchor";
  modelAnchor.add(root);
  content.add(modelAnchor);
  if (manipulator) manipulator.setModelAnchor(modelAnchor);
  syncLevelSelect(root);
  setStatus("Model loaded — Enter AR on device, or drag on desktop");
}

replaceModel(createDemoMesh());

const CUT_NUDGE_MM = 5;

function nudgeCutPlane(deltaMm) {
  const data = bridgeModelRoot?.userData?.bridge;
  if (!data) return;
  let wire = lastCutPlaneWire;
  if (!wire?.enabled) {
    // First forward push enables a cut at scene center, then applies the nudge.
    wire = {
      enabled: true,
      point_mm: (data.sceneCenter || [0, 0, 0]).slice(),
      normal_lps: [0, 0, 1],
      clip_anatomy: true,
      clip_tools: false,
      version: 1,
    };
  }
  const n = wire.normal_lps;
  const p = wire.point_mm;
  applyLocalCut({
    ...wire,
    enabled: true,
    point_mm: [p[0] + n[0] * deltaMm, p[1] + n[1] * deltaMm, p[2] + n[2] * deltaMm],
    normal_lps: n.slice(),
  });
}

manipulator = new Manipulator({
  modelAnchor,
  camera,
  domElement: renderer.domElement,
  onStatus: setStatus,
  scene,
});

async function supportsMode(mode) {
  if (!navigator.xr) return false;
  try {
    return await navigator.xr.isSessionSupported(mode);
  } catch {
    return false;
  }
}

async function supportsAR() {
  return supportsMode("immersive-ar");
}

let xrSession = null;

async function requestXrSession(modeName, ar) {
  // Try with local-floor first; some browsers accept the mode but reject that feature.
  const attempts = ar
    ? [
        {
          requiredFeatures: ["local-floor"],
          optionalFeatures: ["hand-tracking", "layers", "dom-overlay", "hit-test"],
          domOverlay: { root: document.getElementById("hud") },
        },
        {
          optionalFeatures: ["local-floor", "hand-tracking", "layers", "dom-overlay", "hit-test"],
          domOverlay: { root: document.getElementById("hud") },
        },
        {
          optionalFeatures: ["local-floor", "hand-tracking", "hit-test"],
        },
      ]
    : [
        {
          requiredFeatures: ["local-floor"],
          optionalFeatures: ["hand-tracking"],
        },
        {
          optionalFeatures: ["local-floor", "hand-tracking"],
        },
      ];

  let lastError;
  for (const sessionInit of attempts) {
    try {
      return await navigator.xr.requestSession(modeName, sessionInit);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

async function enterXR() {
  if (!navigator.xr) {
    setStatus("WebXR not available — use Chrome/Edge on the XREAL / Android XR headset");
    return;
  }

  const ar = await supportsAR();
  const vr = ar ? false : await supportsMode("immersive-vr");
  if (!ar && !vr) {
    setStatus(
      "Enter AR only works on a headset browser (XREAL / Android XR). Desktop Chrome can preview with drag — open this HTTPS URL on the device.",
    );
    return;
  }

  const modeName = ar ? "immersive-ar" : "immersive-vr";
  try {
    const session = await requestXrSession(modeName, ar);
    await renderer.xr.setSession(session);
    xrSession = session;
    document.body.classList.add("immersive");
    grid.visible = !ar;
    scene.background = ar ? null : new THREE.Color(0x0b1218);
    setStatus(
      ar
        ? "AR — right pinch = pan · left pinch = rotate (within 200 mm)"
        : "VR — right trigger = pan · left trigger = rotate (within 200 mm)",
    );
    session.addEventListener("end", () => {
      xrSession = null;
      document.body.classList.remove("immersive");
      grid.visible = true;
      scene.background = null;
      setStatus("Session ended");
    });
  } catch (err) {
    console.error(err);
    setStatus(`XR start failed: ${err.message || err}`);
  }
}

btnAr.addEventListener("click", enterXR);
btnStopSpin?.addEventListener("click", () => {
  manipulator?.stopAutoRotate();
  setStatus("Idle — right pinch = pan · left pinch = rotate (within 200 mm)");
});
btnClose.addEventListener("click", async () => {
  manipulator?.stopAutoRotate();
  if (xrSession) {
    try {
      await xrSession.end();
    } catch {
      /* ignore */
    }
  }
  setStatus("Closed");
});

modelSelect.addEventListener("change", async () => {
  const val = modelSelect.value;
  try {
    setStatus("Loading…");
    if (val.startsWith("builtin:")) {
      replaceModel(createDemoMesh());
      return;
    }
    const root = await loadFromUrl(`/${val}`);
    replaceModel(root);
  } catch (err) {
    console.error(err);
    setStatus(`Load failed: ${err.message || err}`);
  }
});

fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  try {
    setStatus(`Loading ${file.name}…`);
    const root = await loadFromFile(file);
    replaceModel(root);
  } catch (err) {
    console.error(err);
    setStatus(`Load failed: ${err.message || err}`);
  } finally {
    fileInput.value = "";
  }
});

btnBridge.addEventListener("click", async () => {
  const hostText = bridgeHost.value.trim();
  const token = bridgeToken.value.trim();
  if (!hostText || !token) {
    setStatus("Enter bridge host and token");
    return;
  }
  try {
    const { host, port } = parseBridgeHost(hostText);
    bridgeConnect = { hostText, token, host, port };
    lastPoseSceneVersion = -1;
    lastPoseToolMeshSig = "";
    const root = await loadFromBridge(hostText, token, { onProgress: setStatus });
    replaceModel(root);
    bridgeModelRoot = root;
    if (cutRow) cutRow.hidden = false;
    if (root.userData.status) setStatus(root.userData.status);
    const bridge = root.userData.bridge;
    if (bridge?.toolRoot || bridge?.spineRoot) {
      poseStream.connect({
        host,
        port: bridge.port || port,
        udpPort: bridge.udpPort || 8766,
        token,
      });
    }
  } catch (err) {
    console.error(err);
    bridgeConnect = null;
    clearLevelSelect();
    setStatus(`Bridge failed: ${err.message || err}`);
  }
});

levelSelect?.addEventListener("change", () => {
  if (!bridgeModelRoot) return;
  const level = setBridgeFocusLevel(bridgeModelRoot, levelSelect.value);
  if (level) setStatus(`Bridge live · spine + ${level}`);
});

btnCutToggle?.addEventListener("click", () => {
  const data = bridgeModelRoot?.userData?.bridge;
  if (!data) return;
  const base = lastCutPlaneWire || {
    enabled: false,
    point_mm: (data.sceneCenter || [0, 0, 0]).slice(),
    normal_lps: [0, 0, 1],
    clip_anatomy: true,
    clip_tools: false,
    version: 1,
  };
  applyLocalCut({ ...base, enabled: !base.enabled, point_mm: base.point_mm.slice(), normal_lps: base.normal_lps.slice() });
});

btnCutPlus?.addEventListener("click", () => {
  if (!lastCutPlaneWire?.enabled) return;
  nudgeCutPlane(CUT_NUDGE_MM);
});

btnCutMinus?.addEventListener("click", () => {
  if (!lastCutPlaneWire?.enabled) return;
  nudgeCutPlane(-CUT_NUDGE_MM);
});

btnCutReset?.addEventListener("click", () => {
  const data = bridgeModelRoot?.userData?.bridge;
  if (!data) return;
  applyLocalCut({
    enabled: true,
    point_mm: (data.sceneCenter || [0, 0, 0]).slice(),
    normal_lps: [0, 0, 1],
    clip_anatomy: true,
    clip_tools: false,
    version: 1,
  });
});

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// Soft placement: keep content in front of viewer when session starts
renderer.xr.addEventListener("sessionstart", () => {
  const xrCam = renderer.xr.getCamera(camera);
  // Offset model ~0.55m in front of initial view
  content.position.set(0, 0, -0.55);
  void xrCam;
});

renderer.setAnimationLoop((time, frame) => {
  const now = typeof time === "number" ? time : performance.now();
  const dt = Math.min(50, Math.max(0, now - lastFrameTime));
  lastFrameTime = now;
  manipulator?.update(dt);

  if (frame && renderer.xr.isPresenting) {
    const session = renderer.xr.getSession();
    const refSpace = renderer.xr.getReferenceSpace();
    if (session && refSpace) {
      manipulator.updateXR(frame, refSpace, session);
    }
  } else {
    manipulator?.fingertipGlow?.hideAll();
  }
  // Keep solid cut caps aligned while the user orbits / pans the hologram.
  if (bridgeModelRoot?.userData?.bridge?.cutEnabled) {
    refreshCutPlaneWorld(bridgeModelRoot);
  }
  if (btnStopSpin) btnStopSpin.hidden = !(manipulator && manipulator.autoRotate);
  renderer.render(scene, camera);
});

// Expose helpers for debugging on device
window.holoView = { scene, camera, renderer, replaceModel };

supportsAR().then((ok) => {
  setStatus(
    ok
      ? "WebXR AR ready — open this HTTPS URL on XREAL browser, tap Enter AR"
      : "WebXR AR not detected — desktop preview works; use Chrome/Edge on headset for AR",
  );
});

// Keep Three's XRButton available for browsers that prefer the stock UI.
void XRButton;
void VRButton;
