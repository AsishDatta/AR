import * as THREE from "three";

/** Visible origin + RGB axes, matching Living Aura gizmo intent. */
export function createOriginGizmo(axisLength = 0.18) {
  const group = new THREE.Group();
  group.name = "originGizmo";

  const origin = new THREE.Mesh(
    new THREE.SphereGeometry(0.012, 20, 20),
    new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x444444 }),
  );
  group.add(origin);

  const axes = [
    { dir: new THREE.Vector3(1, 0, 0), color: 0xe63946 },
    { dir: new THREE.Vector3(0, 1, 0), color: 0x2a9d8f },
    { dir: new THREE.Vector3(0, 0, 1), color: 0x457b9d },
  ];

  for (const { dir, color } of axes) {
    const geom = new THREE.CylinderGeometry(0.004, 0.004, axisLength, 10);
    const mat = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.15 });
    const cyl = new THREE.Mesh(geom, mat);
    cyl.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    cyl.position.copy(dir).multiplyScalar(axisLength / 2);
    group.add(cyl);

    const tip = new THREE.Mesh(
      new THREE.ConeGeometry(0.01, 0.025, 12),
      new THREE.MeshStandardMaterial({ color }),
    );
    tip.quaternion.copy(cyl.quaternion);
    tip.position.copy(dir).multiplyScalar(axisLength + 0.01);
    group.add(tip);
  }

  return group;
}
