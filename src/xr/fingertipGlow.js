import * as THREE from "three";

const IDLE = new THREE.Color(0x9ec9ff);
const PINCH = new THREE.Color(0x22e36a);

/**
 * Soft additive spheres that sit on tracked fingertips.
 * Idle = cool glow; pinch = green.
 */
export function createFingertipGlow(scene) {
  const root = new THREE.Group();
  root.name = "fingertipGlows";
  scene.add(root);

  /** @type {Map<string, { tip: THREE.Mesh, halo: THREE.Mesh }>} */
  const byHand = new Map();

  function makePair(key) {
    const tipMat = new THREE.MeshBasicMaterial({
      color: IDLE.clone(),
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const haloMat = new THREE.MeshBasicMaterial({
      color: IDLE.clone(),
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.008, 16, 16), tipMat);
    const halo = new THREE.Mesh(new THREE.SphereGeometry(0.018, 16, 16), haloMat);
    tip.name = `glow-tip-${key}`;
    halo.name = `glow-halo-${key}`;
    tip.visible = false;
    halo.visible = false;
    tip.renderOrder = 999;
    halo.renderOrder = 998;
    root.add(halo);
    root.add(tip);
    const entry = { tip, halo };
    byHand.set(key, entry);
    return entry;
  }

  function ensure(key) {
    return byHand.get(key) || makePair(key);
  }

  /**
   * @param {string} key handedness
   * @param {THREE.Vector3 | null} position index fingertip in XR space
   * @param {boolean} pinching
   */
  function update(key, position, pinching) {
    const entry = ensure(key);
    if (!position) {
      entry.tip.visible = false;
      entry.halo.visible = false;
      return;
    }
    entry.tip.visible = true;
    entry.halo.visible = true;
    entry.tip.position.copy(position);
    entry.halo.position.copy(position);

    const color = pinching ? PINCH : IDLE;
    entry.tip.material.color.copy(color);
    entry.halo.material.color.copy(color);
    entry.tip.material.opacity = pinching ? 0.95 : 0.75;
    entry.halo.material.opacity = pinching ? 0.45 : 0.25;
    const scale = pinching ? 1.35 : 1;
    entry.tip.scale.setScalar(scale);
    entry.halo.scale.setScalar(scale);
  }

  function hideAllExcept(activeKeys) {
    const keep = new Set(activeKeys);
    for (const [key, entry] of byHand) {
      if (!keep.has(key)) {
        entry.tip.visible = false;
        entry.halo.visible = false;
      }
    }
  }

  function hideAll() {
    for (const entry of byHand.values()) {
      entry.tip.visible = false;
      entry.halo.visible = false;
    }
  }

  function dispose() {
    for (const entry of byHand.values()) {
      root.remove(entry.tip);
      root.remove(entry.halo);
      entry.tip.geometry.dispose();
      entry.halo.geometry.dispose();
      entry.tip.material.dispose();
      entry.halo.material.dispose();
    }
    byHand.clear();
    scene.remove(root);
  }

  return { update, hideAll, hideAllExcept, dispose, root };
}
