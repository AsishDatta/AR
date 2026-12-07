import * as THREE from "three";
import { DEFAULT_LPS_TO_AR, lpsPointToArMeters } from "./contract.js";
import { applyMaskVolumeCutPlane } from "./maskVolume.js";
import {
  clearSolidClipCaps,
  rebuildSolidClipCaps,
  syncSolidClipCapPoses,
} from "./solidClip.js";

const _localPoint = new THREE.Vector3();
const _worldPoint = new THREE.Vector3();
const _localNormal = new THREE.Vector3();
const _worldNormal = new THREE.Vector3();
const _normalMatrix = new THREE.Matrix3();
const _plane = new THREE.Plane();

/**
 * Validate /pose.json cut_plane. Invalid or missing → null (fail-closed = clear clips).
 */
export function parseCutPlane(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.enabled !== true) return { enabled: false };
  const point = Array.isArray(raw.point_mm) ? raw.point_mm.map(Number) : null;
  const normal = Array.isArray(raw.normal_lps) ? raw.normal_lps.map(Number) : null;
  if (!point || point.length !== 3 || !point.every(Number.isFinite)) return null;
  if (!normal || normal.length !== 3 || !normal.every(Number.isFinite)) return null;
  const len = Math.hypot(normal[0], normal[1], normal[2]);
  if (len < 1e-9) return null;
  return {
    enabled: true,
    pointMm: point,
    normalLps: [normal[0] / len, normal[1] / len, normal[2] / len],
    clipAnatomy: raw.clip_anatomy !== false,
    clipTools: raw.clip_tools === true,
    version: Number(raw.version) || 1,
  };
}

/** Rotate an LPS direction by the recommended 3×3 (no translation / scale). */
export function lpsDirToAr(nx, ny, nz, rotation = DEFAULT_LPS_TO_AR) {
  const r = rotation;
  return [
    r[0] * nx + r[1] * ny + r[2] * nz,
    r[3] * nx + r[4] * ny + r[5] * nz,
    r[6] * nx + r[7] * ny + r[8] * nz,
  ];
}

function setMaterialClip(mat, planes) {
  if (!mat) return;
  if (Array.isArray(mat)) {
    for (const m of mat) setMaterialClip(m, planes);
    return;
  }
  mat.clippingPlanes = planes;
  mat.clipShadows = true;
  mat.needsUpdate = true;
}

function forEachAnatomyMaterial(root, fn) {
  const data = root?.userData?.bridge;
  if (!data) return;
  const visit = (obj) => {
    if (!obj) return;
    obj.traverse((child) => {
      if (!child.isMesh || !child.material) return;
      if (child.userData?.role === "tool") return;
      if (child.userData?.isMaskVolume) return;
      if (child.userData?.isSolidClipStencil) return;
      if (child.userData?.isSolidClipCap) return;
      fn(child.material);
    });
  };
  visit(data.spineRoot);
  visit(data.focusRoot);
}

function forEachToolMaterial(root, fn) {
  const toolRoot = root?.userData?.bridge?.toolRoot;
  if (!toolRoot) return;
  toolRoot.traverse((child) => {
    if (!child.isMesh || !child.material) return;
    fn(child.material);
  });
}

function setMaskVolumesVisible(root, visible) {
  root?.traverse((child) => {
    if (child.userData?.isMaskVolume) child.visible = visible;
  });
}

/** Ensure anatomy STL shells stay opaque and visible (mask volumes are the solid cut fill). */
function syncStlShellVisibility(root) {
  root?.traverse((child) => {
    if (!child.isMesh || child.userData?.isMaskVolume) return;
    if (child.userData?.role === "tool") return;
    if (child.userData?.isSolidClipStencil || child.userData?.isSolidClipCap) return;
    child.visible = true;
    child.userData.hiddenForMaskSolid = false;
    const mat = child.material;
    if (mat && !Array.isArray(mat)) {
      mat.transparent = false;
      mat.opacity = 1;
      mat.depthWrite = true;
      mat.needsUpdate = true;
    }
  });
}

function writeWorldPlane(root, cutPlane) {
  const data = root.userData.bridge;
  const center = data.sceneCenter || [0, 0, 0];
  const lpsToAr = data.manifest?.lpsToAr || DEFAULT_LPS_TO_AR;
  const spineRoot = data.spineRoot;
  spineRoot.updateMatrixWorld(true);

  const arPoint = lpsPointToArMeters(
    cutPlane.pointMm[0],
    cutPlane.pointMm[1],
    cutPlane.pointMm[2],
    center,
    lpsToAr,
  );
  const arNormal = lpsDirToAr(
    cutPlane.normalLps[0],
    cutPlane.normalLps[1],
    cutPlane.normalLps[2],
    lpsToAr,
  );

  _localPoint.set(arPoint[0], arPoint[1], arPoint[2]);
  _worldPoint.copy(_localPoint).applyMatrix4(spineRoot.matrixWorld);
  _localNormal.set(arNormal[0], arNormal[1], arNormal[2]).normalize();
  _normalMatrix.getNormalMatrix(spineRoot.matrixWorld);
  _worldNormal.copy(_localNormal).applyMatrix3(_normalMatrix).normalize();
  _plane.setFromNormalAndCoplanarPoint(_worldNormal, _worldPoint);

  // Persist local AR plane so inspect transforms can refresh world clip each frame.
  data.cutLocal = {
    point: arPoint.slice(),
    normal: [_localNormal.x, _localNormal.y, _localNormal.z],
    clipAnatomy: cutPlane.clipAnatomy !== false,
    clipTools: !!cutPlane.clipTools,
  };

  if (!data.clipPlanesWorld) data.clipPlanesWorld = [_plane.clone()];
  else data.clipPlanesWorld[0].copy(_plane);

  return data.clipPlanesWorld;
}

export function clearCutPlane(root) {
  if (!root?.userData?.bridge) return;
  forEachAnatomyMaterial(root, (mat) => setMaterialClip(mat, []));
  forEachToolMaterial(root, (mat) => setMaterialClip(mat, []));
  applyMaskVolumeCutPlane(root, null);
  clearSolidClipCaps(root);
  setMaskVolumesVisible(root, true);
  syncStlShellVisibility(root);
  root.userData.bridge.cutLocal = null;
  root.userData.bridge.cutEnabled = false;
}

/**
 * Apply LPS cut plane. STL shells clip with opaque stencil caps (required solid
 * cross-section). Mask volumes add occupancy fill when present.
 */
export function applyCutPlane(root, cutPlane) {
  if (!root?.userData?.bridge) return;
  if (!cutPlane || cutPlane.enabled !== true) {
    clearCutPlane(root);
    return;
  }

  const data = root.userData.bridge;
  if (!data.spineRoot) {
    clearCutPlane(root);
    return;
  }

  const planes = writeWorldPlane(root, cutPlane);
  data.cutEnabled = true;

  // Server sends closed STL shells + vertebra_mask volumes. STL alone is a surface
  // (looks hollow when clipped). Show mask volumes for solid bone fill; keep
  // stencil caps as a backup filled face.
  syncStlShellVisibility(root);
  setMaskVolumesVisible(root, true);
  applyMaskVolumeCutPlane(root, cutPlane);

  if (cutPlane.clipAnatomy !== false) {
    forEachAnatomyMaterial(root, (mat) => {
      setMaterialClip(mat, planes);
      if (mat && !Array.isArray(mat)) {
        mat.side = THREE.DoubleSide;
        mat.needsUpdate = true;
      }
    });
    const needRebuild =
      !data.solidClipHelpers?.length ||
      data.solidClipMeshCount !== countAnatomyMeshes(root);
    if (needRebuild) {
      rebuildSolidClipCaps(root, planes);
      data.solidClipMeshCount = countAnatomyMeshes(root);
    }
    syncSolidClipCapPoses(root);
  } else {
    forEachAnatomyMaterial(root, (mat) => setMaterialClip(mat, []));
    clearSolidClipCaps(root);
  }

  if (cutPlane.clipTools) {
    forEachToolMaterial(root, (mat) => setMaterialClip(mat, planes));
  } else {
    forEachToolMaterial(root, (mat) => setMaterialClip(mat, []));
  }
}

function countAnatomyMeshes(root) {
  let n = 0;
  const data = root?.userData?.bridge;
  const visit = (obj) => {
    if (!obj) return;
    obj.traverse((child) => {
      if (!child.isMesh) return;
      if (child.userData?.role === "tool") return;
      if (child.userData?.isMaskVolume) return;
      if (child.userData?.isSolidClipStencil) return;
      if (child.userData?.isSolidClipCap) return;
      n += 1;
    });
  };
  visit(data?.spineRoot);
  visit(data?.focusRoot);
  return n;
}

/**
 * Recompute world clip + cap poses after inspect orbit/pan/scale.
 * Call once per frame while cut is enabled.
 */
export function refreshCutPlaneWorld(root) {
  const data = root?.userData?.bridge;
  const local = data?.cutLocal;
  if (!data?.cutEnabled || !local || !data.spineRoot) return;

  data.spineRoot.updateMatrixWorld(true);
  _localPoint.set(local.point[0], local.point[1], local.point[2]);
  _worldPoint.copy(_localPoint).applyMatrix4(data.spineRoot.matrixWorld);
  _localNormal.set(local.normal[0], local.normal[1], local.normal[2]).normalize();
  _normalMatrix.getNormalMatrix(data.spineRoot.matrixWorld);
  _worldNormal.copy(_localNormal).applyMatrix3(_normalMatrix).normalize();
  _plane.setFromNormalAndCoplanarPoint(_worldNormal, _worldPoint);

  if (!data.clipPlanesWorld) data.clipPlanesWorld = [_plane.clone()];
  else data.clipPlanesWorld[0].copy(_plane);

  syncSolidClipCapPoses(root);
}
