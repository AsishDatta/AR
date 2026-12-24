import * as THREE from "three";
// AR session buttons commented out.
// import { VRButton } from "three/addons/webxr/VRButton.js";
// import { XRButton } from "three/addons/webxr/XRButton.js";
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
import { Manipulator } from "./xr/manipulator.js";
import { createCropSession, restoreOriginal } from "./segment/cropSession.js";

const statusEl = document.getElementById("status");
const btnAr = document.getElementById("btn-ar");
const btnStopSpin = document.getElementById("btn-stop-spin");
const btnClose = document.getElementById("btn-close");
const modelSelect = document.getElementById("model-select");
const fileInput = document.getElementById("file-input");
const modelUrlForm = document.getElementById("model-url-form");
const modelUrlInput = document.getElementById("model-url");
const boneUrlForm = document.getElementById("bone-url-form");
const boneUrlInput = document.getElementById("bone-url");
const vesselUrlForm = document.getElementById("vessel-url-form");
const vesselUrlInput = document.getElementById("vessel-url");
const btnBone = document.getElementById("btn-bone");
const btnVessels = document.getElementById("btn-vessels");
const btnBoth = document.getElementById("btn-both");
const boneInput = document.getElementById("bone-input");
const vesselInput = document.getElementById("vessel-input");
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
  if (statusEl) statusEl.textContent = msg;
  const hud = document.getElementById("hud-status");
  if (hud) hud.textContent = msg;
  if (btnStopSpin) btnStopSpin.hidden = !(manipulator && manipulator.autoRotate);
  syncViewerChrome();
}

let modelLoadCount = 0;

function showModelLoading() {
  modelLoadCount += 1;
  const overlay = document.getElementById("model-loading");
  const bar = document.getElementById("model-loading-bar");
  const label = document.getElementById("model-loading-label");
  if (overlay) overlay.hidden = false;
  if (bar) {
    bar.classList.add("is-indeterminate");
    bar.style.width = "";
  }
  if (label) label.textContent = "Loading model";
}

function updateModelLoading(info) {
  const bar = document.getElementById("model-loading-bar");
  const label = document.getElementById("model-loading-label");
  if (!bar || !label) return;
  if (info?.phase === "parse") {
    bar.classList.add("is-indeterminate");
    bar.style.width = "";
    label.textContent = "Preparing model";
    return;
  }
  if (info?.total > 0) {
    const pct = Math.min(100, Math.round((info.received / info.total) * 100));
    bar.classList.remove("is-indeterminate");
    bar.style.width = `${pct}%`;
    label.textContent = `Loading model ${pct}%`;
    return;
  }
  bar.classList.add("is-indeterminate");
  bar.style.width = "";
  label.textContent = "Loading model";
}

function hideModelLoading() {
  modelLoadCount = Math.max(0, modelLoadCount - 1);
  if (modelLoadCount) return;
  const overlay = document.getElementById("model-loading");
  if (overlay) overlay.hidden = true;
}

function syncViewerChrome() {
  if (typeof mainLayer === "undefined") return;
  const hasMain = mainLayer.children.length > 0;
  const occupied = hasMain || boneReady || vesselsReady;
  const modelEl = document.getElementById("sum-model");
  const boneEl = document.getElementById("sum-bone");
  const vesselEl = document.getElementById("sum-vessels");
  const readyEl = document.getElementById("sum-ready");
  const empty = document.getElementById("viewport-empty");
  if (modelEl) modelEl.textContent = hasMain ? mainLayer.children[0].name || "Loaded" : "—";
  if (boneEl) boneEl.textContent = !boneReady ? "—" : exclusive === "bone" ? "Visible" : "Loaded";
  if (vesselEl) vesselEl.textContent = !vesselsReady ? "—" : exclusive === "vessels" ? "Visible" : "Loaded";
  if (empty) empty.hidden = occupied;
  if (readyEl) {
    readyEl.textContent = occupied
      ? "Viewer ready. Drag to orbit the view."
      : "Load a model on the left to begin.";
  }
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
// scene.background = null; // AR passthrough commented out
scene.background = new THREE.Color(0x000000);

const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.01, 50);
camera.position.set(0, 1.4, 0.8);

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  alpha: true,
  stencil: true,
  powerPreference: "high-performance",
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(canvasHost.clientWidth || window.innerWidth, canvasHost.clientHeight || window.innerHeight);
// renderer.xr.enabled = true; // AR session commented out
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
grid.visible = false;
room.add(grid);

const content = new THREE.Group();
content.name = "content";
content.position.set(0, 1.2, -0.55);
scene.add(content);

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
  setStatus("Model loaded");
}

const mainLayer = new THREE.Group();
mainLayer.name = "mainLayer";
const boneLayer = new THREE.Group();
boneLayer.name = "boneLayer";
boneLayer.visible = false;
const vesselLayer = new THREE.Group();
vesselLayer.name = "vesselLayer";
vesselLayer.visible = false;

modelAnchor = new THREE.Group();
modelAnchor.name = "modelAnchor";
modelAnchor.add(mainLayer, boneLayer, vesselLayer);
content.add(modelAnchor);

/** null = the loaded STL/PLY, "bone" = bone only, "vessels" = vessels only */
let exclusive = null;
let cropSession = null;
let boneReady = false;
let vesselsReady = false;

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

/* AR session commented out.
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
*/

// AR buttons commented out.
// btnAr.addEventListener("click", enterXR);
// btnStopSpin?.addEventListener("click", () => {
//   manipulator?.stopAutoRotate();
//   setStatus("Idle — right pinch = pan · left pinch = rotate (within 200 mm)");
// });
// btnClose.addEventListener("click", async () => {
//   manipulator?.stopAutoRotate();
//   if (xrSession) {
//     try {
//       await xrSession.end();
//     } catch {
//       /* ignore */
//     }
//   }
//   setStatus("Closed");
// });

// Demo model menu commented out with the rest of the old HUD.
// modelSelect.addEventListener("change", async () => {
//   const val = modelSelect.value;
//   try {
//     setStatus("Loading…");
//     if (val.startsWith("builtin:")) {
//       replaceModel(createDemoMesh());
//       return;
//     }
//     const root = await loadFromUrl(`/${val}`);
//     replaceModel(root);
//   } catch (err) {
//     console.error(err);
//     setStatus(`Load failed: ${err.message || err}`);
//   }
// });

const BONE_COLOR = 0xf0e6d2;
const VESSEL_COLOR = 0xd7263d;

function disposeObject(obj) {
  obj.userData?.original?.geometry?.dispose?.();
  obj.traverse((child) => {
    if (child.geometry) child.geometry.dispose?.();
    if (child.material) {
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      mats.forEach((mat) => mat.dispose?.());
    }
  });
}

function swapLayer(layer, root) {
  cropSession?.close();
  while (layer.children.length) {
    const child = layer.children[0];
    layer.remove(child);
    disposeObject(child);
  }
  layer.add(root);
}

function syncAnatomyButtons() {
  if (btnBone) btnBone.classList.toggle("active", exclusive === "bone");
  if (btnVessels) btnVessels.classList.toggle("active", exclusive === "vessels");
  if (btnBoth) btnBoth.classList.toggle("active", exclusive == null && mainLayer.children.length > 0);
}

function applyExclusiveView() {
  cropSession?.close();
  const boneOn = exclusive === "bone";
  const vesselsOn = exclusive === "vessels";
  boneLayer.visible = boneOn;
  vesselLayer.visible = vesselsOn;
  mainLayer.visible = !boneOn && !vesselsOn;
  syncAnatomyButtons();
}

function meshNameFromAddress(url) {
  const path = String(url).split("?")[0].split("#")[0];
  const name = path.split("/").filter(Boolean).pop() || url;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function assertMeshAddress(url) {
  const path = url.split("?")[0].split("#")[0].toLowerCase();
  if (!path.endsWith(".stl") && !path.endsWith(".ply")) {
    throw new Error("Address must end in .stl or .ply");
  }
}

async function loadModelAddress(url) {
  assertMeshAddress(url);
  const name = meshNameFromAddress(url);
  setStatus(`Loading ${name}…`);
  showModelLoading();
  try {
    const root = await loadFromUrl(url, { onProgress: updateModelLoading });
    root.name = name;
    swapLayer(mainLayer, root);
    exclusive = null;
    applyExclusiveView();
    setStatus(`Loaded ${name}`);
  } finally {
    hideModelLoading();
  }
}

async function loadBoneAddress(url) {
  assertMeshAddress(url);
  const name = meshNameFromAddress(url);
  setStatus(`Loading bone ${name}…`);
  showModelLoading();
  try {
    const root = await loadFromUrl(url, { color: BONE_COLOR, onProgress: updateModelLoading });
    root.name = name;
    swapLayer(boneLayer, root);
    boneReady = true;
    if (exclusive === "bone") exclusive = null;
    applyExclusiveView();
    setStatus(`Bone loaded (${name}) — hidden until you press Show Bone`);
  } finally {
    hideModelLoading();
  }
}

async function loadVesselAddress(url) {
  assertMeshAddress(url);
  const name = meshNameFromAddress(url);
  setStatus(`Loading vessels ${name}…`);
  showModelLoading();
  try {
    const root = await loadFromUrl(url, { color: VESSEL_COLOR, onProgress: updateModelLoading });
    root.name = name;
    swapLayer(vesselLayer, root);
    vesselsReady = true;
    if (exclusive === "vessels") exclusive = null;
    applyExclusiveView();
    setStatus(`Vessels loaded (${name}) — hidden until you press Show Vessels`);
  } finally {
    hideModelLoading();
  }
}

function bindAddressForm(form, input, load) {
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const url = input?.value.trim();
    if (!url) {
      setStatus("Enter an STL or PLY address");
      return;
    }
    try {
      await load(url);
    } catch (err) {
      console.error(err);
      setStatus(`Load failed: ${err.message || err}`);
    }
  });
}

fileInput?.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (!file) return;
  try {
    setStatus(`Loading ${file.name}…`);
    showModelLoading();
    const root = await loadFromFile(file, { onProgress: updateModelLoading });
    root.name = file.name;
    swapLayer(mainLayer, root);
    exclusive = null;
    applyExclusiveView();
    setStatus(`Loaded ${file.name}`);
  } catch (err) {
    console.error(err);
    setStatus(`Load failed: ${err.message || err}`);
  } finally {
    hideModelLoading();
  }
});

bindAddressForm(modelUrlForm, modelUrlInput, loadModelAddress);
bindAddressForm(boneUrlForm, boneUrlInput, loadBoneAddress);
bindAddressForm(vesselUrlForm, vesselUrlInput, loadVesselAddress);

function isSpineBoneName(name) {
  return name === "spine_C4_L5_bone.stl" || name === "spine_C4_L5_bone_crop.stl";
}

async function showSpineBone() {
  const mainName = mainLayer.children[0]?.name || "";
  const boneName = boneLayer.children[0]?.name || "";
  if (!isSpineBoneName(mainName) && !isSpineBoneName(boneName)) {
    try {
      await loadModelAddress(DEFAULT_MODEL_URL);
    } catch (err) {
      console.error(err);
      setStatus(`Load failed: ${err.message || err}`);
      return false;
    }
  }
  exclusive = isSpineBoneName(boneLayer.children[0]?.name || "") ? "bone" : null;
  applyExclusiveView();
  const shown = exclusive === "bone" ? boneLayer.children[0]?.name : mainLayer.children[0]?.name;
  setStatus(`Showing ${shown || "spine_C4_L5_bone.stl"}`);
  return true;
}

btnBoth?.addEventListener("click", () => {
  showSpineBone();
});

btnBone?.addEventListener("click", () => {
  showSpineBone();
});

btnVessels?.addEventListener("click", () => showPermission("Muscle view"));

boneInput?.addEventListener("change", async () => {
  const file = boneInput.files?.[0];
  boneInput.value = "";
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".stl")) {
    setStatus("Bone must be an STL file");
    return;
  }
  try {
    setStatus(`Loading bone ${file.name}…`);
    showModelLoading();
    const root = await loadFromFile(file, { color: BONE_COLOR, onProgress: updateModelLoading });
    root.name = file.name;
    swapLayer(boneLayer, root);
    boneReady = true;
    if (exclusive === "bone") exclusive = null;
    applyExclusiveView();
    setStatus(`Bone loaded (${file.name}) — hidden until you press Show Bone`);
  } catch (err) {
    console.error(err);
    setStatus(`Bone load failed: ${err.message || err}`);
  } finally {
    hideModelLoading();
  }
});

vesselInput?.addEventListener("change", async () => {
  const file = vesselInput.files?.[0];
  vesselInput.value = "";
  if (!file) return;
  if (!file.name.toLowerCase().endsWith(".stl")) {
    setStatus("Vessels must be an STL file");
    return;
  }
  try {
    setStatus(`Loading vessels ${file.name}…`);
    showModelLoading();
    const root = await loadFromFile(file, { color: VESSEL_COLOR, onProgress: updateModelLoading });
    root.name = file.name;
    swapLayer(vesselLayer, root);
    vesselsReady = true;
    if (exclusive === "vessels") exclusive = null;
    applyExclusiveView();
    setStatus(`Vessels loaded (${file.name}) — hidden until you press Show Vessels`);
  } catch (err) {
    console.error(err);
    setStatus(`Vessels load failed: ${err.message || err}`);
  } finally {
    hideModelLoading();
  }
});

/* Bridge, vertebra level, and cut plane commented out with AR.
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
*/

function fitCanvas() {
  const w = canvasHost.clientWidth || window.innerWidth;
  const h = canvasHost.clientHeight || window.innerHeight;
  if (!w || !h) return;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
  renderer.domElement.style.width = "100%";
  renderer.domElement.style.height = "100%";
}
fitCanvas();
window.addEventListener("resize", fitCanvas);
if (typeof ResizeObserver !== "undefined") new ResizeObserver(fitCanvas).observe(canvasHost);

const btnFullscreen = document.getElementById("btn-fullscreen");
function pageFillOn() {
  return document.body.classList.contains("view-fill");
}
function setPageFill(on) {
  document.body.classList.toggle("view-fill", on);
  if (btnFullscreen) {
    btnFullscreen.textContent = on ? "Exit" : "Full screen";
    btnFullscreen.setAttribute("aria-pressed", on ? "true" : "false");
  }
  requestAnimationFrame(fitCanvas);
}
btnFullscreen?.addEventListener("click", () => setPageFill(!pageFillOn()));
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && pageFillOn() && !document.getElementById("splash")) {
    setPageFill(false);
  }
});

/* AR session placement commented out.
renderer.xr.addEventListener("sessionstart", () => {
  const xrCam = renderer.xr.getCamera(camera);
  content.position.set(0, 0, -0.55);
  void xrCam;
});
*/

renderer.setAnimationLoop((time) => {
  const now = typeof time === "number" ? time : performance.now();
  const dt = Math.min(50, Math.max(0, now - lastFrameTime));
  lastFrameTime = now;
  manipulator?.update(dt);
  // AR hand tracking commented out.
  manipulator?.fingertipGlow?.hideAll();
  renderer.render(scene, camera);
});

window.holoView = {
  scene,
  camera,
  renderer,
  loadModelFile: async (file) => {
    const root = await loadFromFile(file);
    root.name = file.name;
    swapLayer(mainLayer, root);
    exclusive = null;
    applyExclusiveView();
    return root;
  },
  loadBoneFile: async (file) => {
    const root = await loadFromFile(file, { color: BONE_COLOR });
    root.name = file.name;
    swapLayer(boneLayer, root);
    boneReady = true;
    if (exclusive === "bone") exclusive = null;
    applyExclusiveView();
    return root;
  },
  loadVesselFile: async (file) => {
    const root = await loadFromFile(file, { color: VESSEL_COLOR });
    root.name = file.name;
    swapLayer(vesselLayer, root);
    vesselsReady = true;
    if (exclusive === "vessels") exclusive = null;
    applyExclusiveView();
    return root;
  },
  showBone() {
    if (!boneReady) return false;
    exclusive = "bone";
    applyExclusiveView();
    return true;
  },
  showVessels() {
    if (!vesselsReady) return false;
    exclusive = "vessels";
    applyExclusiveView();
    return true;
  },
  hideAnatomy() {
    exclusive = null;
    applyExclusiveView();
  },
};

setStatus("Drag to rotate · scroll to zoom · right-drag to pan.");

function dismissSplash() {
  const splash = document.getElementById("splash");
  if (!splash || splash.classList.contains("is-leaving")) return;
  splash.classList.add("is-leaving");
  const remove = () => splash.remove();
  splash.addEventListener("transitionend", remove, { once: true });
  setTimeout(remove, 700);
  requestAnimationFrame(fitCanvas);
}

function playOpening() {
  const bar = document.getElementById("splash-bar");
  const label = document.getElementById("splash-status");
  const openBtn = document.getElementById("splash-open");
  if (openBtn) openBtn.textContent = "Opening…";
  const cues = [
    [0.15, "Loading modules and opening PLANATOMY…"],
    [0.48, "Preparing the PLANATOMY spatial viewer…"],
    [0.82, "Opening PLANATOMY…"],
  ];
  const duration = 2400;
  const start = performance.now();
  const frame = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - (1 - t) ** 3;
    if (bar) bar.style.width = `${8 + eased * 92}%`;
    const cue = [...cues].reverse().find(([at]) => t >= at);
    if (cue && label) label.textContent = cue[1];
    if (t < 1) requestAnimationFrame(frame);
    else setTimeout(dismissSplash, 260);
  };
  requestAnimationFrame(frame);
}

playOpening();
document.getElementById("splash-enter")?.addEventListener("click", dismissSplash);
document.getElementById("splash-dismiss")?.addEventListener("click", dismissSplash);
document.getElementById("btn-bone-file")?.addEventListener("click", () => boneInput?.click());
document.getElementById("btn-vessels-file")?.addEventListener("click", () => vesselInput?.click());

function bindPanelToggle(button, panel, openedMark, closedMark) {
  button?.addEventListener("click", () => {
    if (!panel || !button) return;
    const open = panel.hidden;
    if (open && window.matchMedia("(max-width: 760px)").matches) {
      for (const other of document.querySelectorAll("#view-tools, #patient-panel")) {
        if (other === panel || other.hidden) continue;
        other.hidden = true;
        const otherBtn = document.querySelector(`[aria-controls="${other.id}"]`);
        if (!otherBtn) continue;
        otherBtn.setAttribute("aria-expanded", "false");
        otherBtn.textContent = other.id === "view-tools" ? "▸" : "◂";
      }
    }
    panel.hidden = !open;
    button.setAttribute("aria-expanded", open ? "true" : "false");
    button.textContent = open ? openedMark : closedMark;
    requestAnimationFrame(fitCanvas);
  });
}
bindPanelToggle(document.getElementById("btn-panel"), document.getElementById("view-tools"), "◂", "▸");
bindPanelToggle(document.getElementById("btn-patient-panel"), document.getElementById("patient-panel"), "▸", "◂");

function showPermission(feature) {
  const permit = document.getElementById("permit");
  const text = document.getElementById("permit-text");
  if (!permit) return;
  if (text) text.textContent = `You do not have the permission to open ${feature}.`;
  permit.hidden = false;
}
function hidePermission() {
  const permit = document.getElementById("permit");
  if (permit) permit.hidden = true;
}
function visibleAnatomyMesh() {
  const layer = exclusive === "bone" ? boneLayer : exclusive === "vessels" ? vesselLayer : mainLayer;
  if (!layer?.visible) return null;
  let mesh = null;
  layer.traverse((child) => {
    if (mesh || !child.isMesh || child.userData.cropHandle) return;
    mesh = child;
  });
  return mesh;
}

cropSession = createCropSession({
  camera,
  domElement: renderer.domElement,
  getMesh: visibleAnatomyMesh,
  onStatus: setStatus,
  onOpenChange(open) {
    document.getElementById("btn-segment")?.classList.toggle("active", open);
    if (open && window.matchMedia("(max-width: 760px)").matches) {
      const tools = document.getElementById("view-tools");
      const toggle = document.getElementById("btn-panel");
      if (tools) tools.hidden = true;
      if (toggle) {
        toggle.setAttribute("aria-expanded", "false");
        toggle.textContent = "▸";
      }
    }
  },
  onCropped({ name, triangles }) {
    setStatus(`Showing ${name} · ${triangles.toLocaleString()} triangles`);
  },
});

document.getElementById("btn-segment")?.addEventListener("click", () => cropSession.toggle());

function resetVisibleModel() {
  cropSession?.close();
  const restored = restoreOriginal(visibleAnatomyMesh());
  if (!restored) {
    setStatus("Already showing the original model");
    return;
  }
  setStatus(`Reset to ${restored.name} · ${restored.triangles.toLocaleString()} triangles`);
}
document.getElementById("btn-seg-reset")?.addEventListener("click", resetVisibleModel);
document.getElementById("btn-muscle")?.addEventListener("click", () => showPermission("Muscle view"));
document.getElementById("permit-close")?.addEventListener("click", hidePermission);
document.getElementById("permit")?.addEventListener("click", (event) => {
  if (event.target?.id === "permit") hidePermission();
});

document.getElementById("btn-patient-more")?.addEventListener("click", () => {
  const more = document.getElementById("patient-more");
  const btn = document.getElementById("btn-patient-more");
  if (!more || !btn) return;
  const open = more.hidden;
  more.hidden = !open;
  btn.textContent = open ? "View less" : "View more";
  btn.setAttribute("aria-expanded", open ? "true" : "false");
});
window.addEventListener("keydown", (event) => {
  if (!document.getElementById("splash")) return;
  if (event.key === "Escape" || event.key === "Enter") dismissSplash();
});

const DEFAULT_MODEL_URL = "/models/spine_C4_L5_bone.stl";

async function loadDefaultMeshes() {
  try {
    await loadModelAddress(DEFAULT_MODEL_URL);
    setStatus("Loaded spine_C4_L5_bone.stl");
  } catch (err) {
    console.error(err);
    setStatus(`Load failed: ${err.message || err}`);
  }
}

loadDefaultMeshes();
