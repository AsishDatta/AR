import * as THREE from "three";

/**
 * Required solid cut path (ar_web_receiver_connection.md §8):
 * stencil-capped clipping on closed STL shells — opaque filled bone face.
 * Matches Three.js webgl_clipping_stencil / desktop vtkClipClosedSurface.
 */

const _coplanar = new THREE.Vector3();
const _lookTarget = new THREE.Vector3();
const _localPos = new THREE.Vector3();
const _localTarget = new THREE.Vector3();

function createStencilPair(geometry, planes, renderOrder) {
  const group = new THREE.Group();
  group.name = "solidClipStencil";
  group.userData.isSolidClipStencil = true;

  const base = {
    colorWrite: false,
    depthWrite: false,
    depthTest: false,
    stencilWrite: true,
    stencilFunc: THREE.AlwaysStencilFunc,
  };

  const backMat = new THREE.MeshBasicMaterial({
    ...base,
    side: THREE.BackSide,
    clippingPlanes: planes,
    stencilFail: THREE.IncrementWrapStencilOp,
    stencilZFail: THREE.IncrementWrapStencilOp,
    stencilZPass: THREE.IncrementWrapStencilOp,
  });

  const frontMat = new THREE.MeshBasicMaterial({
    ...base,
    side: THREE.FrontSide,
    clippingPlanes: planes,
    stencilFail: THREE.DecrementWrapStencilOp,
    stencilZFail: THREE.DecrementWrapStencilOp,
    stencilZPass: THREE.DecrementWrapStencilOp,
  });

  const meshBack = new THREE.Mesh(geometry, backMat);
  meshBack.renderOrder = renderOrder;
  meshBack.frustumCulled = false;
  meshBack.userData.isSolidClipStencil = true;

  const meshFront = new THREE.Mesh(geometry, frontMat);
  meshFront.renderOrder = renderOrder;
  meshFront.frustumCulled = false;
  meshFront.userData.isSolidClipStencil = true;

  group.add(meshBack, meshFront);
  return group;
}

function anatomyMeshes(root) {
  const out = [];
  const data = root?.userData?.bridge;
  if (!data) return out;
  const visit = (obj) => {
    if (!obj) return;
    obj.traverse((child) => {
      if (!child.isMesh || !child.geometry) return;
      if (child.userData?.role === "tool") return;
      if (child.userData?.isMaskVolume) return;
      if (child.userData?.isSolidClipStencil) return;
      if (child.userData?.isSolidClipCap) return;
      out.push(child);
    });
  };
  visit(data.spineRoot);
  visit(data.focusRoot);
  return out;
}

function disposeObject(obj) {
  obj.traverse((c) => {
    if (c.geometry && c.userData?.ownsGeometry) c.geometry.dispose?.();
    if (c.material) {
      if (Array.isArray(c.material)) c.material.forEach((m) => m.dispose?.());
      else c.material.dispose?.();
    }
  });
}

export function clearSolidClipCaps(root) {
  const data = root?.userData?.bridge;
  if (!data) return;
  const helpers = data.solidClipHelpers;
  if (Array.isArray(helpers)) {
    for (const h of helpers) {
      h.parent?.remove(h);
      disposeObject(h);
    }
  }
  data.solidClipHelpers = [];
  data.solidClipPlane = null;
  data.solidClipCapParent = null;
}

/**
 * Build stencil + opaque bone cap for every anatomy STL.
 * `planes` is a shared THREE.Plane[] (world space), mutated in place each frame.
 */
export function rebuildSolidClipCaps(root, planes) {
  clearSolidClipCaps(root);
  const data = root?.userData?.bridge;
  if (!data || !planes?.length) return;

  const parent = data.spineRoot || root;
  const helpers = [];
  const meshes = anatomyMeshes(root);
  // Large enough in spineRoot local metres (pre / post fit-scale children).
  const planeGeom = new THREE.PlaneGeometry(2.5, 2.5);
  let order = 20;

  for (const mesh of meshes) {
    mesh.updateMatrixWorld(true);

    const stencil = createStencilPair(mesh.geometry, planes, order);
    stencil.position.copy(mesh.position);
    stencil.quaternion.copy(mesh.quaternion);
    stencil.scale.copy(mesh.scale);
    mesh.parent.add(stencil);
    helpers.push(stencil);

    // Cap: opaque marrow tone from vertebra color_rgba (docs §8).
    const baseColor = mesh.material?.color
      ? mesh.material.color.clone()
      : new THREE.Color(0xd8d0c4);
    const capColor = baseColor.clone().multiplyScalar(0.82);
    // Opaque marrow fill — docs §8 require filled cross-section (not hollow shells).
    const capMat = new THREE.MeshStandardMaterial({
      color: capColor,
      metalness: 0.05,
      roughness: 0.65,
      transparent: false,
      opacity: 1,
      depthWrite: true,
      side: THREE.DoubleSide,
      clippingPlanes: [],
      clipShadows: false,
      stencilWrite: true,
      stencilRef: 0,
      stencilFunc: THREE.NotEqualStencilFunc,
      stencilFail: THREE.ReplaceStencilOp,
      stencilZFail: THREE.ReplaceStencilOp,
      stencilZPass: THREE.ReplaceStencilOp,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    const cap = new THREE.Mesh(planeGeom, capMat);
    cap.userData.isSolidClipCap = true;
    cap.userData.ownsGeometry = false;
    cap.renderOrder = order + 0.1;
    cap.frustumCulled = false;
    cap.onAfterRender = (renderer) => {
      renderer.clearStencil();
    };
    // Same space as spineRoot so inspect scale/orbit keeps the cap aligned.
    parent.add(cap);
    helpers.push(cap);
    order += 2;
  }

  const firstCap = helpers.find((h) => h.userData?.isSolidClipCap);
  if (firstCap) firstCap.userData.ownsGeometry = true;

  data.solidClipHelpers = helpers;
  data.solidClipPlane = planes[0];
  data.solidClipCapParent = parent;
}

/** Place opaque caps on the current world clip plane (converted into spineRoot local). */
export function syncSolidClipCapPoses(root) {
  const data = root?.userData?.bridge;
  const plane = data?.solidClipPlane;
  const parent = data?.solidClipCapParent;
  if (!plane || !parent || !data?.solidClipHelpers) return;

  parent.updateMatrixWorld(true);
  plane.coplanarPoint(_coplanar);
  _lookTarget.copy(_coplanar).add(plane.normal);

  _localPos.copy(_coplanar);
  parent.worldToLocal(_localPos);
  _localTarget.copy(_lookTarget);
  parent.worldToLocal(_localTarget);

  for (const h of data.solidClipHelpers) {
    if (!h.userData?.isSolidClipCap) continue;
    h.position.copy(_localPos);
    h.lookAt(_localTarget);
  }
}
