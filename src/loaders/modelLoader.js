import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import {
  anatomyCenterMm,
  arExtentFromBoundsMm,
  bridgeProxyUrl,
  fitScaleFromExtent,
  getBridgeRelayOrigin,
  pageNeedsPublicRelay,
  parseBridgeHost,
  parseManifest,
} from "../bridge/contract.js";
import { createMaskVolumeMesh, createMaskVolumeMeshFromArOccupancy } from "../bridge/maskVolume.js";
import { voxelizeGeometryAr } from "../bridge/voxelizeMesh.js";

/** Lateral offset for the focus vertebra (Aura FOCUS_OFFSET_X_M). */
export const FOCUS_OFFSET_X_M = 0.42;

const gltfLoader = new GLTFLoader();
const stlLoader = new STLLoader();
const plyLoader = new PLYLoader();

export function fitModel(root, targetSize = 0.35) {
  root.position.set(0, 0, 0);
  root.scale.set(1, 1, 1);
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  const scale = targetSize / maxDim;
  // Scale first, then cancel the center in parent space. Offsetting by the
  // unscaled center leaves large STL/PLY files outside the camera.
  root.scale.setScalar(scale);
  root.position.copy(center).multiplyScalar(-scale);
  root.updateMatrixWorld(true);
  return root;
}

function applyDefaultMaterial(object) {
  object.traverse((child) => {
    if (!child.isMesh) return;
    child.castShadow = true;
    child.receiveShadow = true;
    if (!child.material || child.material.isMeshBasicMaterial) {
      child.material = new THREE.MeshStandardMaterial({
        color: 0x8ecae6,
        metalness: 0.15,
        roughness: 0.45,
        side: THREE.DoubleSide,
      });
    } else if (Array.isArray(child.material)) {
      child.material = child.material.map((m) => {
        m.side = THREE.DoubleSide;
        return m;
      });
    } else {
      child.material.side = THREE.DoubleSide;
    }
  });
  return object;
}

function meshFromStlBuffer(buffer, color, opacity = 1) {
  const geometry = stlLoader.parse(buffer);
  geometry.computeVertexNormals();
  const useFacetColors = color == null && applyStlFacetColors(geometry, buffer);
  return new THREE.Mesh(
    geometry,
    new THREE.MeshStandardMaterial({
      color: useFacetColors ? 0xffffff : (color ?? 0xb8d4e8),
      vertexColors: useFacetColors,
      metalness: 0.08,
      roughness: 0.48,
      side: THREE.DoubleSide,
      transparent: opacity < 0.999,
      opacity,
      depthWrite: opacity >= 0.999,
    }),
  );
}

/**
 * Binary STL facet colours (VisCAM when bit 15 is set, Magics otherwise).
 * Three's STLLoader only reads these when the header contains "COLOR=".
 */
function applyStlFacetColors(geometry, buffer) {
  if (geometry.hasColors && geometry.getAttribute("color")) return true;
  const arrayBuffer = buffer instanceof ArrayBuffer
    ? buffer
    : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  if (arrayBuffer.byteLength < 84) return false;
  const reader = new DataView(arrayBuffer);
  const faces = reader.getUint32(80, true);
  if (!faces || 84 + faces * 50 !== arrayBuffer.byteLength) return false;

  const sampleCount = Math.min(faces, 2000);
  const step = Math.max(1, Math.floor(faces / sampleCount));
  let sampled = 0;
  let nonzero = 0;
  let bit15 = 0;
  for (let face = 0; face < faces; face += step) {
    sampled += 1;
    const packed = reader.getUint16(84 + face * 50 + 48, true);
    if (!packed) continue;
    nonzero += 1;
    if (packed & 0x8000) bit15 += 1;
  }
  if (nonzero < sampled * 0.5) return false;

  const viscam = bit15 > nonzero * 0.5;
  const colors = new Float32Array(faces * 9);
  const color = new THREE.Color();
  for (let face = 0; face < faces; face += 1) {
    const packed = reader.getUint16(84 + face * 50 + 48, true);
    const r = viscam ? ((packed >> 10) & 31) / 31 : (packed & 31) / 31;
    const g = ((packed >> 5) & 31) / 31;
    const b = viscam ? (packed & 31) / 31 : ((packed >> 10) & 31) / 31;
    color.setRGB(r, g, b, THREE.SRGBColorSpace);
    const base = face * 9;
    for (let vertex = 0; vertex < 3; vertex += 1) {
      colors[base + vertex * 3] = color.r;
      colors[base + vertex * 3 + 1] = color.g;
      colors[base + vertex * 3 + 2] = color.b;
    }
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geometry.hasColors = true;
  return true;
}

function meshFromPlyBuffer(buffer, color) {
  const geometry = plyLoader.parse(buffer);
  if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
  const hasColors = color == null && geometry.getAttribute("color") != null;
  return new THREE.Mesh(
    geometry,
    new THREE.MeshStandardMaterial({
      color: hasColors ? 0xffffff : (color ?? 0xb8d4e8),
      vertexColors: hasColors,
      metalness: 0.08,
      roughness: 0.48,
      side: THREE.DoubleSide,
    }),
  );
}

/**
 * Bake CT LPS millimetres into AR metres around `centerMm`.
 * Same as Living `LpsArTransform.meshLpsMmToArMeters` /
 * streaming `p_ar = mm_to_m * (R @ (p_lps - center))`.
 */
function bakeLpsMmToAr(geometry, centerMm, rotation, mmToMeters = 0.001) {
  geometry.translate(-centerMm[0], -centerMm[1], -centerMm[2]);
  const s = mmToMeters;
  const r = rotation;
  geometry.applyMatrix4(
    new THREE.Matrix4().set(
      r[0] * s, r[1] * s, r[2] * s, 0,
      r[3] * s, r[4] * s, r[5] * s, 0,
      r[6] * s, r[7] * s, r[8] * s, 0,
      0, 0, 0, 1,
    ),
  );
  geometry.computeVertexNormals();
}

/** Uniform fit from bridge extent — never re-centre from a Three.js bbox (that breaks LPS layout). */
function bridgeFitScale(manifest, targetSize) {
  const fromManifest = fitScaleFromExtent(manifest.sceneExtentM, targetSize);
  if (fromManifest) return fromManifest;
  const derived = arExtentFromBoundsMm(manifest.sceneBoundsMm, manifest.mmToMeters || 0.001);
  const fromBounds = fitScaleFromExtent(derived, targetSize);
  if (fromBounds) return fromBounds;
  return 1;
}

function boundsCenterMm(bounds) {
  return [(bounds[0] + bounds[1]) / 2, (bounds[2] + bounds[3]) / 2, (bounds[4] + bounds[5]) / 2];
}

function disposeObject3D(obj) {
  obj.traverse((c) => {
    if (c.geometry) c.geometry.dispose?.();
    if (c.userData?.maskUniforms?.uOccupancy?.value) {
      c.userData.maskUniforms.uOccupancy.value.dispose?.();
    }
    if (c.material) {
      if (Array.isArray(c.material)) c.material.forEach((m) => m.dispose?.());
      else c.material.dispose?.();
    }
  });
}

function anatomyLevels(manifest, anatomy) {
  const fromMeshes = [];
  const seen = new Set();
  for (const m of anatomy) {
    if (!m.level || seen.has(m.level)) continue;
    seen.add(m.level);
    fromMeshes.push(m.level);
  }
  if (manifest.availableLevels?.length) {
    const withMesh = manifest.availableLevels.filter((lv) => seen.has(lv));
    if (withMesh.length) return withMesh;
  }
  return fromMeshes;
}

/** Prefer isolated mesh for a level (higher detail), else vertebra_level / any. */
function pickDescForLevel(anatomy, level) {
  const forLevel = anatomy.filter((m) => m.level === level);
  return (
    forLevel.find((m) => m.role === "vertebra_isolated") ||
    forLevel.find((m) => m.role === "vertebra_level") ||
    forLevel[0] ||
    null
  );
}

function defaultFocusLevel(manifest, anatomy, levels) {
  if (manifest.activeLevel && levels.includes(manifest.activeLevel)) return manifest.activeLevel;
  if (manifest.focusLevel && levels.includes(manifest.focusLevel)) return manifest.focusLevel;
  if (manifest.focusMeshId) {
    const focus = anatomy.find((m) => m.id === manifest.focusMeshId);
    if (focus?.level && levels.includes(focus.level)) return focus.level;
  }
  const isolated = anatomy.find((m) => m.role === "vertebra_isolated");
  if (isolated?.level && levels.includes(isolated.level)) return isolated.level;
  return levels[0] || null;
}

function focusCenterForDesc(manifest, desc) {
  if (
    manifest.focusCenterMm &&
    (desc.id === manifest.focusMeshId ||
      desc.level === manifest.focusLevel ||
      desc.level === manifest.activeLevel ||
      desc.role === "vertebra_isolated")
  ) {
    return manifest.focusCenterMm.slice();
  }
  return boundsCenterMm(desc.boundsMm);
}

function makeMeshFromCache(entry, centerMm, rotation, mmToMeters = 0.001) {
  const color = new THREE.Color(entry.desc.colorRgba[0], entry.desc.colorRgba[1], entry.desc.colorRgba[2]);
  const mesh = meshFromStlBuffer(entry.buffer, color, entry.desc.opacity);
  bakeLpsMmToAr(mesh.geometry, centerMm, rotation, mmToMeters);
  mesh.name = entry.desc.id;
  mesh.userData.level = entry.desc.level;
  mesh.userData.role = entry.desc.role;
  return mesh;
}

/** Tip-centered tool mesh tinted from manifest color_rgba (gold / green ext / blue traj). */
function makeToolMeshFromCache(entry, rotation, mmToMeters = 0.001) {
  const mesh = makeMeshFromCache(entry, [0, 0, 0], rotation, mmToMeters);
  mesh.userData.toolId = entry.desc.id;
  const [cr, cg, cb, ca] = entry.desc.colorRgba;
  mesh.material.color.setRGB(cr, cg, cb);
  const alpha = Number.isFinite(ca) ? ca : entry.desc.opacity;
  mesh.material.opacity = alpha;
  mesh.material.transparent = alpha < 0.999;
  mesh.material.depthWrite = alpha >= 0.999;
  // Visibility is owned by ToolRoot (ar_web_receiver_connection.md §6).
  mesh.visible = true;
  return mesh;
}

function ensureToolRoot(data) {
  if (data.toolRoot && data.toolRoot.parent === data.spineRoot) return data.toolRoot;
  const toolRoot = new THREE.Group();
  toolRoot.name = "toolRoot";
  toolRoot.visible = false;
  data.spineRoot.add(toolRoot);
  data.toolRoot = toolRoot;
  return toolRoot;
}

function removeToolMeshes(data) {
  if (!data) return;
  const root = data.toolRoot;
  if (root) {
    while (root.children.length) {
      const child = root.children[0];
      root.remove(child);
      data.meshCache?.delete(child.name);
      disposeObject3D(child);
    }
    root.visible = false;
  }
  data.toolMeshes = [];
  data.toolMesh = null;
}

/**
 * Rebuild the focus vertebra clone for a dual-root bridge scene.
 * Returns the selected level label, or null if the root is not a bridge dual scene.
 */
export function setBridgeFocusLevel(root, level) {
  const data = root?.userData?.bridge;
  if (!data?.focusScale || !data?.meshCache) return null;
  const desc = pickDescForLevel(data.anatomy, level) || data.anatomy.find((m) => m.id === level);
  if (!desc) return null;
  const entry = data.meshCache.get(desc.id);
  if (!entry) return null;

  while (data.focusScale.children.length) {
    const child = data.focusScale.children[0];
    data.focusScale.remove(child);
    disposeObject3D(child);
  }

  const center = focusCenterForDesc(data.manifest, desc);
  const mesh = makeMeshFromCache(
    entry,
    center,
    data.manifest.lpsToAr,
    data.manifest.mmToMeters || 0.001,
  );
  // Focus copy is always fully opaque for inspection.
  mesh.material.transparent = false;
  mesh.material.opacity = 1;
  mesh.material.depthWrite = true;
  data.focusScale.add(mesh);

  data.focusLevel = desc.level || desc.id;
  root.userData.status = `Bridge live · spine + ${data.focusLevel}`;
  data.focusRoot.visible = true;
  return data.focusLevel;
}

export function getBridgeFocusLevels(root) {
  return root?.userData?.bridge?.levels?.slice() || [];
}

export function getBridgeFocusLevel(root) {
  return root?.userData?.bridge?.focusLevel || null;
}

export function createDemoMesh() {
  const geo = new THREE.TorusKnotGeometry(0.12, 0.04, 180, 24);
  const mat = new THREE.MeshStandardMaterial({
    color: 0x7eb8da,
    metalness: 0.25,
    roughness: 0.35,
  });
  const mesh = new THREE.Mesh(geo, mat);
  const root = new THREE.Group();
  root.name = "modelRoot";
  root.add(mesh);
  return root;
}

async function readResponseBuffer(response, onProgress) {
  const total = Number(response.headers.get("content-length")) || 0;
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    onProgress?.({ phase: "download", received: buffer.byteLength, total: buffer.byteLength || total });
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    onProgress?.({ phase: "download", received, total });
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

export async function loadFromUrl(url, { targetSize = 0.35, color, onProgress } = {}) {
  const lower = url.split("?")[0].split("#")[0].toLowerCase();
  if (lower.endsWith(".stl") || lower.endsWith(".ply")) {
    let buffer;
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      buffer = await readResponseBuffer(response, onProgress);
    } catch (err) {
      if (err instanceof TypeError) throw new Error("Cannot fetch that address");
      throw err;
    }
    onProgress?.({ phase: "parse" });
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const root = new THREE.Group();
    root.name = "modelRoot";
    root.add(lower.endsWith(".ply") ? meshFromPlyBuffer(buffer, color) : meshFromStlBuffer(buffer, color));
    return fitModel(root, targetSize);
  }

  const gltf = await gltfLoader.loadAsync(url);
  const root = new THREE.Group();
  root.name = "modelRoot";
  root.add(gltf.scene);
  applyDefaultMaterial(root);
  return fitModel(root, targetSize);
}

export async function loadFromFile(file, { targetSize = 0.35, color, onProgress } = {}) {
  const name = file.name.toLowerCase();
  onProgress?.({ phase: "download", received: 0, total: file.size || 0 });
  const buffer = await file.arrayBuffer();
  onProgress?.({ phase: "download", received: buffer.byteLength, total: buffer.byteLength });
  onProgress?.({ phase: "parse" });
  await new Promise((resolve) => requestAnimationFrame(resolve));

  if (name.endsWith(".stl")) {
    const root = new THREE.Group();
    root.name = "modelRoot";
    root.add(meshFromStlBuffer(buffer, color));
    return fitModel(root, targetSize);
  }

  if (name.endsWith(".ply")) {
    const root = new THREE.Group();
    root.name = "modelRoot";
    root.add(meshFromPlyBuffer(buffer, color));
    return fitModel(root, targetSize);
  }

  if (name.endsWith(".glb") || name.endsWith(".gltf")) {
    const blob = new Blob([buffer]);
    const url = URL.createObjectURL(blob);
    try {
      return await loadFromUrl(url, { targetSize });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  throw new Error(`Unsupported file type: ${file.name}`);
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * hologram_bridge volume contract:
 * - GET /volumes/<id>.raw.gz → body is the gzip *file* (no Content-Encoding).
 *   Client gunzips once; sha256(raw) == descriptor.sha256; len(raw) == byte_length.
 * - GET /volumes/<id>.raw → uncompressed uint8; sha256(body) == descriptor.sha256.
 */
async function gunzipToUint8(arrayBuffer) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("This browser cannot decompress mask volumes (no DecompressionStream).");
  }
  const stream = new Response(arrayBuffer).body.pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function decodeVolumeOccupancy(arrayBuffer, expectedSha256, expectedVoxels) {
  const bytes = new Uint8Array(arrayBuffer);
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  let raw = isGzip ? await gunzipToUint8(arrayBuffer) : bytes;
  if (expectedVoxels && raw.length !== expectedVoxels) {
    // Allow longer buffers with trailing padding, but not short.
    if (raw.length < expectedVoxels) {
      throw new Error(`Volume voxels ${raw.length} < expected ${expectedVoxels}.`);
    }
    raw = raw.subarray(0, expectedVoxels);
  }
  if (expectedSha256 && /^[0-9a-f]{64}$/.test(expectedSha256)) {
    const hex = await sha256Hex(raw);
    if (hex !== expectedSha256) {
      throw new Error("Volume raw checksum mismatch (sha256 is of uncompressed occupancy).");
    }
  }
  return raw;
}

async function bridgeFetch(host, port, token, path) {
  const url = bridgeProxyUrl(host, port, path);
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
  } catch (err) {
    const relay = getBridgeRelayOrigin();
    if (relay) {
      throw new Error(`Cannot reach the relay at ${relay}. Keep the tunnel running on the bridge PC.`);
    }
    throw new Error(`Cannot reach the PLANATOMY server (${err.message || err}). Restart npm run dev and reload this page.`);
  }
  if (res.status === 401 || res.status === 403) throw new Error("Wrong pairing token.");
  if (!res.ok) {
    let detail = `HTTP ${res.status} for ${path}`;
    try {
      const body = await res.json();
      if (body?.error) detail = body.error;
    } catch {
      /* body was not JSON */
    }
    throw new Error(detail);
  }
  return res;
}

/**
 * Load the Living hologram bridge:
 *   Authorization: Bearer <token>
 *   GET /manifest.json → all anatomy STLs
 * Dual view (Aura SPINE_PLUS_FOCUS): spineRoot + focusRoot offset by FOCUS_OFFSET_X_M.
 * Level changes reuse the in-memory STL cache (no re-fetch).
 */
export async function loadFromBridge(hostText, tokenText, { targetSize = 0.45, onProgress } = {}) {
  const token = String(tokenText || "").trim();
  if (!token) throw new Error("Enter the pairing token.");
  if (pageNeedsPublicRelay() && !getBridgeRelayOrigin()) {
    throw new Error("Enter the relay URL from the bridge PC (the trycloudflare.com link).");
  }
  const { host, port } = parseBridgeHost(hostText);
  const progress = (msg) => onProgress?.(msg);

  progress(`Connecting to ${host}:${port}…`);
  const manRes = await bridgeFetch(host, port, token, "/manifest.json");
  const manifest = parseManifest(await manRes.text());
  if (manifest.meshes.length === 0) {
    throw new Error("Connected. Waiting for the PC to publish a scene.");
  }

  const anatomy = manifest.meshes.filter((m) => m.role !== "tool");
  const tools = manifest.meshes.filter((m) => m.role === "tool");
  const toLoad = anatomy.length > 0 ? anatomy : [];
  if (toLoad.length === 0 && tools.length === 0) {
    throw new Error("Manifest has no meshes.");
  }

  const allFetch = [...toLoad, ...tools];
  const meshCache = new Map();
  for (let i = 0; i < allFetch.length; i++) {
    const desc = allFetch[i];
    progress(`Loading ${desc.level || desc.id} (${i + 1}/${allFetch.length})…`);
    const stlRes = await bridgeFetch(host, port, token, desc.url);
    const buf = await stlRes.arrayBuffer();
    if (desc.sha256 && /^[0-9a-f]{64}$/.test(desc.sha256) && (await sha256Hex(buf)) !== desc.sha256) {
      throw new Error(`Mesh ${desc.id} is corrupt (checksum mismatch).`);
    }
    meshCache.set(desc.id, { buffer: buf, desc });
  }

  // Shared anatomy pivot from the bridge (never per-vertebra, never tool).
  const sceneCenter = anatomyCenterMm(manifest);
  const mmToM = manifest.mmToMeters || 0.001;
  const levels = anatomyLevels(manifest, toLoad);
  const hasLevels = levels.length > 0;

  const root = new THREE.Group();
  root.name = "modelRoot";

  const spineRoot = new THREE.Group();
  spineRoot.name = "spineRoot";
  root.add(spineRoot);

  // All anatomy: bake around scene_center_mm with recommended_lps_to_ar_rotation.
  for (const desc of toLoad) {
    const entry = meshCache.get(desc.id);
    const mesh = makeMeshFromCache(entry, sceneCenter, manifest.lpsToAr, mmToM);
    spineRoot.add(mesh);
  }

  // Mask-solid occupancy volumes (filled cut faces). Companion STLs remain as cortex shells.
  const volumes = Array.isArray(manifest.volumes) ? manifest.volumes : [];
  const volumeMeshes = [];
  const levelsWithVolume = new Set();
  for (let i = 0; i < volumes.length; i++) {
    const vdesc = volumes[i];
    progress(`Loading mask ${vdesc.level || vdesc.id} (${i + 1}/${volumes.length})…`);
    try {
      const volRes = await bridgeFetch(host, port, token, vdesc.url);
      const payload = await volRes.arrayBuffer();
      const expectedVoxels = vdesc.dims[0] * vdesc.dims[1] * vdesc.dims[2];
      const occupancy = await decodeVolumeOccupancy(payload, vdesc.sha256, expectedVoxels);
      const companion = toLoad.find((m) => m.level && vdesc.level && m.level === vdesc.level);
      if (companion?.colorRgba) {
        vdesc.colorRgba = companion.colorRgba.slice(0, 3).concat([1]);
      } else if (vdesc.colorRgba) {
        /* keep bridge color */
      }
      const vmesh = createMaskVolumeMesh(vdesc, occupancy, sceneCenter, manifest.lpsToAr);
      vmesh.visible = true;
      spineRoot.add(vmesh);
      volumeMeshes.push(vmesh);
      if (vdesc.level) levelsWithVolume.add(vdesc.level);
    } catch (err) {
      console.warn(`[bridge] mask volume ${vdesc.id} skipped:`, err);
    }
  }

  // Client solid fill for any level still missing a mask volume (bridge optional).
  {
    const anatomyMeshes = spineRoot.children.filter(
      (c) => c.isMesh && c.userData?.role !== "tool" && !c.userData?.isMaskVolume,
    );
    for (let i = 0; i < anatomyMeshes.length; i++) {
      const mesh = anatomyMeshes[i];
      const lvl = mesh.userData?.level;
      if (lvl && levelsWithVolume.has(lvl)) continue;
      progress(`Building mask-solid ${lvl || mesh.name} (${i + 1}/${anatomyMeshes.length})…`);
      try {
        const vox = voxelizeGeometryAr(mesh.geometry, { maxDim: 56 });
        const col = mesh.material?.color;
        const colorRgb = col ? [col.r, col.g, col.b] : [0.86, 0.84, 0.8];
        const vmesh = createMaskVolumeMeshFromArOccupancy({
          id: `${mesh.name || "vertebra"}_mask_local`,
          level: lvl || "",
          occupancy: vox.occupancy,
          dims: vox.dims,
          originAr: vox.originAr,
          spacingAr: vox.spacingAr,
          colorRgb,
        });
        vmesh.visible = true;
        spineRoot.add(vmesh);
        volumeMeshes.push(vmesh);
        if (lvl) levelsWithVolume.add(lvl);
      } catch (err) {
        console.warn(`[bridge] local mask-solid for ${mesh.name} skipped:`, err);
      }
    }
  }

  // Keep closed STL shells opaque (cortex). Mask volumes provide solid cut fill underneath.
  spineRoot.traverse((child) => {
    if (!child.isMesh || child.userData?.isMaskVolume) return;
    if (child.userData?.role === "tool") return;
    child.visible = true;
    child.userData.hiddenForMaskSolid = false;
    if (child.material && !Array.isArray(child.material)) {
      child.material.transparent = false;
      child.material.opacity = 1;
      child.material.depthWrite = true;
      child.material.needsUpdate = true;
    }
  });

  // Shared ToolRoot: all role=tool meshes share one tip + rotation (Windows +/- swaps ext/traj).
  const toolRoot = new THREE.Group();
  toolRoot.name = "toolRoot";
  toolRoot.visible = false;
  spineRoot.add(toolRoot);
  const toolMeshes = [];
  for (const desc of tools) {
    const mesh = makeToolMeshFromCache(meshCache.get(desc.id), manifest.lpsToAr, mmToM);
    toolRoot.add(mesh);
    toolMeshes.push(mesh);
  }

  // Aura: liveFitScale = target / max(scene_extent_m). No geometric recentre.
  const fitScale = bridgeFitScale(manifest, targetSize);
  spineRoot.scale.setScalar(fitScale);
  spineRoot.position.set(0, 0, 0);

  const focusRoot = new THREE.Group();
  focusRoot.name = "focusRoot";
  focusRoot.position.set(FOCUS_OFFSET_X_M, 0, 0);
  root.add(focusRoot);

  const focusScale = new THREE.Group();
  focusScale.name = "focusScale";
  focusScale.scale.setScalar(fitScale);
  focusRoot.add(focusScale);

  root.userData.bridge = {
    manifest,
    anatomy: toLoad,
    meshCache,
    levels,
    focusRoot,
    focusScale,
    spineRoot,
    toolRoot,
    toolMeshes,
    volumeMeshes,
    /** @deprecated use toolRoot / toolMeshes */
    toolMesh: toolMeshes[0] || null,
    sceneCenter,
    fitScale,
    udpPort: manifest.udpPort,
    focusLevel: null,
    host,
    port,
    token,
    /** Last pose.tool_mesh_sig applied (tip +/- look-ahead geometry). */
    toolMeshSig: "",
  };

  if (hasLevels) {
    const focusLevel = defaultFocusLevel(manifest, toLoad, levels);
    setBridgeFocusLevel(root, focusLevel);
  } else {
    focusRoot.visible = false;
    root.userData.status = `Bridge live · ${toLoad.length || allFetch.length} mesh${(toLoad.length || allFetch.length) === 1 ? "" : "es"}`;
  }
  if (toolMeshes.length && root.userData.status) {
    const ids = toolMeshes.map((m) => m.name).join("+");
    root.userData.status += ` · ${toolMeshes.length} tool${toolMeshes.length === 1 ? "" : "s"} (${ids}) wait for pose`;
  }
  if (volumeMeshes.length && root.userData.status) {
    const bridgeN = levelsWithVolume.size;
    root.userData.status += ` · mask-solid ×${volumeMeshes.length}` +
      (volumes.length ? ` (${bridgeN} from bridge)` : " (local fill)");
  }

  root.updateMatrixWorld(true);
  return root;
}

/**
 * Reload tip-centered tools from /manifest.json (ar_web_receiver_connection-2.md §3/§6).
 * Called when pose.scene_version or pose.tool_mesh_sig changes after tip +/-.
 * Re-downloads tool STLs when sha256 changes — same id tool_ext_0 can mean new geometry.
 *
 * @param {{ onProgress?: (msg: string) => void, toolMeshSig?: string, force?: boolean }} [opts]
 * @returns {Promise<boolean>} true if ToolRoot children were replaced
 */
export async function syncBridgeTools(root, { onProgress, toolMeshSig, force = true } = {}) {
  const data = root?.userData?.bridge;
  if (!data?.host || !data?.token || !data?.spineRoot) return false;

  const progress = (msg) => onProgress?.(msg);
  progress(`Refreshing tools (scene v${data.manifest.sceneVersion})…`);
  const manRes = await bridgeFetch(data.host, data.port, data.token, "/manifest.json");
  const manifest = parseManifest(await manRes.text());
  const tools = manifest.meshes.filter((m) => m.role === "tool");

  // Skip only when caller did not force and nothing tool-related changed.
  if (!force) {
    const prevTools = (data.manifest.meshes || []).filter((m) => m.role === "tool");
    const sameVersion = manifest.sceneVersion === data.manifest.sceneVersion;
    const sameSig = toolMeshSig == null || toolMeshSig === data.toolMeshSig;
    const sameHashes =
      prevTools.length === tools.length &&
      tools.every((t) => prevTools.some((p) => p.id === t.id && p.sha256 === t.sha256));
    if (sameVersion && sameSig && sameHashes) return false;
  }

  const mmToM = manifest.mmToMeters || 0.001;
  progress(`Scene v${manifest.sceneVersion} · reloading ${tools.length} tool mesh${tools.length === 1 ? "" : "es"}…`);

  // Drop previous tool children; do not keep an old tool_ext_0 just because the id matches.
  removeToolMeshes(data);
  for (const prev of (data.manifest.meshes || []).filter((m) => m.role === "tool")) {
    data.meshCache.delete(prev.id);
  }
  const toolRoot = ensureToolRoot(data);

  const toolMeshes = [];
  for (let i = 0; i < tools.length; i++) {
    const desc = tools[i];
    progress(`Loading ${desc.id} (${i + 1}/${tools.length})…`);
    const stlRes = await bridgeFetch(data.host, data.port, data.token, desc.url);
    const buf = await stlRes.arrayBuffer();
    if (desc.sha256 && /^[0-9a-f]{64}$/.test(desc.sha256) && (await sha256Hex(buf)) !== desc.sha256) {
      throw new Error(`Mesh ${desc.id} is corrupt (checksum mismatch).`);
    }
    const entry = { buffer: buf, desc };
    data.meshCache.set(desc.id, entry);
    const mesh = makeToolMeshFromCache(entry, manifest.lpsToAr, mmToM);
    toolRoot.add(mesh);
    toolMeshes.push(mesh);
  }

  data.toolMeshes = toolMeshes;
  data.toolMesh = toolMeshes[0] || null;
  data.toolRoot = toolRoot;
  data.manifest = manifest;
  data.sceneCenter = anatomyCenterMm(manifest);
  data.udpPort = manifest.udpPort;
  if (toolMeshSig != null) data.toolMeshSig = String(toolMeshSig);

  const ids = toolMeshes.map((m) => m.name).join("+") || "none";
  const base = String(root.userData.status || "Bridge live")
    .replace(/\s·\s\d+ tools? \([^)]*\)(?: wait for pose)?/, "")
    .replace(/\s·\spose:.*$/, "");
  root.userData.status =
    toolMeshes.length > 0
      ? `${base} · ${toolMeshes.length} tool${toolMeshes.length === 1 ? "" : "s"} (${ids})`
      : base;
  return true;
}
