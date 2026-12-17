import * as THREE from "three";
import { fitModel } from "../loaders/modelLoader.js";

const BOX_COLOR = 0x3df0ff;
const HANDLE_COLOR = 0x7af6ff;
const MIN_GAP = 0.5;

const HANDLE_NAMES = ["x-min", "x-max", "y-min", "y-max", "z-min", "z-max"];

/**
 * Keep triangles whose centroid sits inside the box. Crossing triangles stay whole
 * so facet colors are not split.
 */
export function cropGeometry(geometry, box) {
  const position = geometry.getAttribute("position");
  if (!position) return null;
  const color = geometry.getAttribute("color");
  const index = geometry.getIndex();
  const triCount = index ? index.count / 3 : position.count / 3;
  const keep = new Uint8Array(triCount);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  let kept = 0;

  for (let tri = 0; tri < triCount; tri += 1) {
    const i0 = index ? index.getX(tri * 3) : tri * 3;
    const i1 = index ? index.getX(tri * 3 + 1) : tri * 3 + 1;
    const i2 = index ? index.getX(tri * 3 + 2) : tri * 3 + 2;
    a.fromBufferAttribute(position, i0);
    b.fromBufferAttribute(position, i1);
    c.fromBufferAttribute(position, i2);
    const x = (a.x + b.x + c.x) / 3;
    const y = (a.y + b.y + c.y) / 3;
    const z = (a.z + b.z + c.z) / 3;
    if (x < box.min.x || x > box.max.x || y < box.min.y || y > box.max.y || z < box.min.z || z > box.max.z) {
      continue;
    }
    keep[tri] = 1;
    kept += 1;
  }
  if (!kept) return null;

  const positions = new Float32Array(kept * 9);
  const colors = color ? new Float32Array(kept * 9) : null;
  let write = 0;
  for (let tri = 0; tri < triCount; tri += 1) {
    if (!keep[tri]) continue;
    for (let corner = 0; corner < 3; corner += 1) {
      const i = index ? index.getX(tri * 3 + corner) : tri * 3 + corner;
      positions[write] = position.getX(i);
      positions[write + 1] = position.getY(i);
      positions[write + 2] = position.getZ(i);
      if (colors) {
        colors[write] = color.getX(i);
        colors[write + 1] = color.getY(i);
        colors[write + 2] = color.getZ(i);
      }
      write += 3;
    }
  }

  const next = new THREE.BufferGeometry();
  next.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  if (colors) next.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  next.computeVertexNormals();
  next.userData.triangleCount = kept;
  return next;
}

function croppedName(name) {
  const raw = String(name || "model.stl");
  const match = raw.match(/^(.*?)(\.(?:stl|ply))?$/i);
  const stem = (match?.[1] || "model").replace(/_crop$/i, "");
  const ext = (match?.[2] || ".stl").toLowerCase();
  return `${stem}_crop${ext}`;
}

export function restoreOriginal(mesh) {
  const root = mesh?.parent;
  const original = root?.userData?.original;
  if (!mesh || !original?.geometry) return null;
  const previous = mesh.geometry;
  mesh.geometry = original.geometry.clone();
  if (previous && previous !== original.geometry) previous.dispose();
  root.position.copy(original.position);
  root.quaternion.copy(original.quaternion);
  root.scale.copy(original.scale);
  root.name = original.name;
  mesh.name = original.meshName || original.name;
  root.updateMatrixWorld(true);
  const count = mesh.geometry.getAttribute("position")?.count || 0;
  return { name: root.name, triangles: count / 3 };
}

export function createCropSession({ camera, domElement, getMesh, onStatus, onOpenChange, onCropped }) {
  const panel = document.getElementById("segment-panel");
  const applyBtn = document.getElementById("btn-seg-apply");
  const inputs = {
    "x-min": document.getElementById("seg-xmin"),
    "x-max": document.getElementById("seg-xmax"),
    "y-min": document.getElementById("seg-ymin"),
    "y-max": document.getElementById("seg-ymax"),
    "z-min": document.getElementById("seg-zmin"),
    "z-max": document.getElementById("seg-zmax"),
  };

  const session = {
    mesh: null,
    box: null,
    group: null,
    handles: [],
    drag: null,
    busy: false,
    writingInputs: false,
    raycaster: new THREE.Raycaster(),
    ndc: new THREE.Vector2(),
    axisVec: new THREE.Vector3(),
    worldAxis: new THREE.Vector3(),
    camDir: new THREE.Vector3(),
    planeNormal: new THREE.Vector3(),
    facePoint: new THREE.Vector3(),
    centerTmp: new THREE.Vector3(),
    hitPoint: new THREE.Vector3(),
    plane: new THREE.Plane(),

    isOpen() {
      return !!this.mesh;
    },

    toggle() {
      if (this.isOpen()) this.close();
      else this.open();
    },

    open() {
      if (this.isOpen()) this.close();
      const mesh = getMesh();
      if (!mesh?.geometry) {
        onStatus("Load a model before segmentation");
        return;
      }
      mesh.geometry.computeBoundingBox();
      if (!mesh.geometry.boundingBox || mesh.geometry.boundingBox.isEmpty()) {
        onStatus("This model has no triangles to crop");
        return;
      }
      this.mesh = mesh;
      this.box = mesh.geometry.boundingBox.clone();
      this.group = new THREE.Group();
      this.group.name = "cropBox";
      const helper = new THREE.Box3Helper(this.box, BOX_COLOR);
      helper.material.depthTest = false;
      helper.frustumCulled = false;
      helper.renderOrder = 10;
      this.group.add(helper);

      const sphere = new THREE.SphereGeometry(1, 14, 10);
      const material = new THREE.MeshBasicMaterial({
        color: HANDLE_COLOR,
        depthTest: false,
        toneMapped: false,
      });
      this.handles = HANDLE_NAMES.map((name) => {
        const handle = new THREE.Mesh(sphere, material);
        handle.name = name;
        handle.userData.cropHandle = true;
        handle.frustumCulled = false;
        handle.renderOrder = 11;
        const [axis, edge] = name.split("-");
        handle.userData.axis = axis;
        handle.userData.edge = edge;
        this.group.add(handle);
        return handle;
      });
      mesh.add(this.group);
      this.placeHandles();
      this.writeInputs();
      if (panel) panel.hidden = false;
      onOpenChange(true);
      onStatus("Drag a box face, then Apply");
    },

    close() {
      const wasOpen = !!this.mesh;
      this.drag = null;
      this.busy = false;
      if (applyBtn) applyBtn.disabled = false;
      if (this.group) {
        this.group.parent?.remove(this.group);
        this.group.traverse((obj) => {
          if (obj.userData?.cropHandle) return;
          obj.geometry?.dispose?.();
          const mats = obj.material ? (Array.isArray(obj.material) ? obj.material : [obj.material]) : [];
          mats.forEach((mat) => mat.dispose?.());
        });
        this.handles[0]?.geometry?.dispose?.();
        this.handles[0]?.material?.dispose?.();
        this.group = null;
        this.handles = [];
      }
      this.mesh = null;
      this.box = null;
      if (panel) panel.hidden = true;
      domElement.style.cursor = "";
      if (wasOpen) onOpenChange(false);
    },

    fitBox() {
      if (!this.mesh) return;
      this.mesh.geometry.computeBoundingBox();
      const bounds = this.mesh.geometry.boundingBox;
      if (!bounds || bounds.isEmpty()) return;
      this.box.copy(bounds);
      this.placeHandles();
      this.writeInputs();
    },

    placeHandles() {
      if (!this.box) return;
      const { min, max } = this.box;
      const cx = (min.x + max.x) / 2;
      const cy = (min.y + max.y) / 2;
      const cz = (min.z + max.z) / 2;
      const size = Math.max(max.x - min.x, max.y - min.y, max.z - min.z, 1);
      const radius = size * 0.045;
      const spots = {
        "x-min": [min.x, cy, cz],
        "x-max": [max.x, cy, cz],
        "y-min": [cx, min.y, cz],
        "y-max": [cx, max.y, cz],
        "z-min": [cx, cy, min.z],
        "z-max": [cx, cy, max.z],
      };
      for (const handle of this.handles) {
        const spot = spots[handle.name];
        handle.position.set(spot[0], spot[1], spot[2]);
        handle.scale.setScalar(radius);
      }
    },

    writeInputs() {
      if (!this.box) return;
      this.writingInputs = true;
      const { min, max } = this.box;
      const values = {
        "x-min": min.x,
        "x-max": max.x,
        "y-min": min.y,
        "y-max": max.y,
        "z-min": min.z,
        "z-max": max.z,
      };
      for (const [name, input] of Object.entries(inputs)) {
        if (input) input.value = values[name].toFixed(2);
      }
      this.writingInputs = false;
    },

    readInputs() {
      const value = (name) => Number(inputs[name]?.value);
      const minX = value("x-min");
      const maxX = value("x-max");
      const minY = value("y-min");
      const maxY = value("y-max");
      const minZ = value("z-min");
      const maxZ = value("z-max");
      if (![minX, maxX, minY, maxY, minZ, maxZ].every(Number.isFinite)) return null;
      return { minX, maxX, minY, maxY, minZ, maxZ };
    },

    applyInputs() {
      if (!this.box || this.writingInputs) return;
      const values = this.readInputs();
      if (!values) return;
      this.box.min.set(
        Math.min(values.minX, values.maxX),
        Math.min(values.minY, values.maxY),
        Math.min(values.minZ, values.maxZ),
      );
      this.box.max.set(
        Math.max(values.minX, values.maxX),
        Math.max(values.minY, values.maxY),
        Math.max(values.minZ, values.maxZ),
      );
      this.placeHandles();
    },

    pick(event) {
      if (!this.mesh) return null;
      const rect = domElement.getBoundingClientRect();
      this.ndc.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      this.ndc.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
      this.raycaster.setFromCamera(this.ndc, camera);
      this.mesh.updateWorldMatrix(true, true);
      const hits = this.raycaster.intersectObjects(this.handles, false);
      return hits[0]?.object || null;
    },

    axisHit(event, axis, current) {
      const rect = domElement.getBoundingClientRect();
      this.ndc.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      this.ndc.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
      this.raycaster.setFromCamera(this.ndc, camera);
      this.axisVec.set(axis === "x" ? 1 : 0, axis === "y" ? 1 : 0, axis === "z" ? 1 : 0);
      this.mesh.updateWorldMatrix(true, false);
      this.worldAxis.copy(this.axisVec).transformDirection(this.mesh.matrixWorld);
      camera.getWorldDirection(this.camDir);
      this.planeNormal.copy(this.worldAxis).cross(this.camDir).cross(this.worldAxis);
      if (this.planeNormal.lengthSq() < 1e-8) this.planeNormal.copy(this.camDir);
      this.planeNormal.normalize();
      this.box.getCenter(this.centerTmp);
      this.facePoint.copy(this.centerTmp);
      this.facePoint[axis] = current;
      this.mesh.localToWorld(this.facePoint);
      this.plane.setFromNormalAndCoplanarPoint(this.planeNormal, this.facePoint);
      if (!this.raycaster.ray.intersectPlane(this.plane, this.hitPoint)) return null;
      this.mesh.worldToLocal(this.hitPoint);
      return this.hitPoint[axis];
    },

    onPointerDown(event) {
      if (!this.mesh || event.button !== 0) return;
      const handle = this.pick(event);
      if (!handle) return;
      event.preventDefault();
      event.stopPropagation();
      this.drag = { pointerId: event.pointerId, axis: handle.userData.axis, edge: handle.userData.edge };
      domElement.style.cursor = "grabbing";
    },

    onPointerMove(event) {
      if (this.drag && event.pointerId === this.drag.pointerId) {
        const { axis, edge } = this.drag;
        const current = edge === "min" ? this.box.min[axis] : this.box.max[axis];
        const value = this.axisHit(event, axis, current);
        if (value == null) return;
        if (edge === "min") this.box.min[axis] = Math.min(value, this.box.max[axis] - MIN_GAP);
        else this.box.max[axis] = Math.max(value, this.box.min[axis] + MIN_GAP);
        this.placeHandles();
        this.writeInputs();
        return;
      }
      if (!this.mesh || event.target !== domElement) return;
      const hit = this.pick(event);
      domElement.style.cursor = hit ? "grab" : "";
    },

    onPointerUp(event) {
      if (!this.drag || event.pointerId !== this.drag.pointerId) return;
      this.drag = null;
      domElement.style.cursor = "";
    },

    async apply() {
      if (!this.mesh || this.busy) return;
      this.busy = true;
      if (applyBtn) applyBtn.disabled = true;
      onStatus("Cropping…");
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const mesh = this.mesh;
      const root = mesh.parent;
      const next = cropGeometry(mesh.geometry, this.box);
      if (!next) {
        this.busy = false;
        if (applyBtn) applyBtn.disabled = false;
        onStatus("Nothing inside the box");
        return;
      }
      const previous = mesh.geometry;
      if (root && !root.userData.original) {
        root.userData.original = {
          name: root.name,
          meshName: mesh.name,
          geometry: previous.clone(),
          position: root.position.clone(),
          quaternion: root.quaternion.clone(),
          scale: root.scale.clone(),
        };
      }
      mesh.geometry = next;
      previous.dispose();
      const name = croppedName(root?.name || mesh.name);
      if (root) root.name = name;
      mesh.name = name;
      const triangles = next.userData.triangleCount;
      this.close();
      if (root) fitModel(root, 0.35);
      onCropped({ name, triangles });
    },
  };

  domElement.addEventListener("pointerdown", (event) => session.onPointerDown(event), true);
  window.addEventListener("pointermove", (event) => session.onPointerMove(event));
  window.addEventListener("pointerup", (event) => session.onPointerUp(event));
  window.addEventListener("pointercancel", (event) => session.onPointerUp(event));
  for (const input of Object.values(inputs)) {
    input?.addEventListener("input", () => session.applyInputs());
    input?.addEventListener("change", () => session.writeInputs());
  }
  document.getElementById("btn-seg-fit")?.addEventListener("click", () => session.fitBox());
  document.getElementById("btn-seg-cancel")?.addEventListener("click", () => {
    session.close();
    onStatus("Segmentation cancelled");
  });
  applyBtn?.addEventListener("click", () => session.apply());
  return session;
}
