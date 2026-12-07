import * as THREE from "three";
import { DEFAULT_LPS_TO_AR, lpsPointToArMeters } from "./contract.js";
import { lpsDirToAr } from "./cutPlane.js";

/**
 * Raymarch occupancy (uint8) as solid bone fill. Cut plane in world space
 * produces a filled cross-section (unlike hollow STL shells).
 */
const VERT = /* glsl */ `
varying vec3 vLocalPos;
void main() {
  vLocalPos = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const FRAG = /* glsl */ `
precision highp float;
precision highp sampler3D;

uniform sampler3D uOccupancy;
uniform vec3 uDims;
uniform vec3 uColor;
uniform float uOpacity;
uniform float uThreshold;
uniform int uClipEnabled;
uniform vec3 uClipNormal;
uniform float uClipConstant;
uniform mat4 uModelMatrix;
uniform mat4 uInverseModelMatrix;
uniform vec3 uCameraWorld;

varying vec3 vLocalPos;

bool insideUnit(vec3 p) {
  return all(greaterThanEqual(p, vec3(-0.001))) && all(lessThanEqual(p, vec3(1.001)));
}

void main() {
  // BackSide box: fragment is on the far face. March toward the camera through the volume.
  // Keep the last dense sample so the visible surface is the one nearest the camera
  // (outer cortex or the solid cut face where the clip plane meets bone).
  vec3 exitP = vLocalPos + 0.5;
  vec3 camLocal = (uInverseModelMatrix * vec4(uCameraWorld, 1.0)).xyz + 0.5;
  vec3 dir = camLocal - exitP;
  float dirLen = length(dir);
  if (dirLen < 1e-6) discard;
  dir /= dirLen;

  float stepSize = 1.0 / max(max(uDims.x, uDims.y), uDims.z);
  stepSize = max(stepSize * 0.4, 0.002);

  vec3 p = exitP + dir * stepSize * 0.25;
  bool hit = false;
  vec3 hitP = p;
  bool onClipFace = false;

  for (int i = 0; i < 384; i++) {
    if (!insideUnit(p)) break;

    vec3 worldP = (uModelMatrix * vec4(p - 0.5, 1.0)).xyz;
    if (uClipEnabled == 1) {
      float side = dot(uClipNormal, worldP) + uClipConstant;
      if (side > 0.0) {
        if (hit) {
          // Left kept bone into the clipped half → solid cut face.
          onClipFace = true;
          break;
        }
        p += dir * stepSize;
        continue;
      }
    }

    float dens = texture(uOccupancy, clamp(p, 0.0, 1.0)).r;
    if (dens >= uThreshold) {
      hit = true;
      hitP = p;
      if (uClipEnabled == 1) {
        float d = abs(dot(uClipNormal, worldP) + uClipConstant);
        if (d < stepSize * 3.0) onClipFace = true;
      }
    } else if (hit) {
      // Exited bone toward the camera — hitP is the near opaque surface.
      break;
    }
    p += dir * stepSize;
  }
  if (!hit) discard;

  vec3 eps = 1.0 / uDims;
  float dx = texture(uOccupancy, clamp(hitP + vec3(eps.x, 0.0, 0.0), 0.0, 1.0)).r
           - texture(uOccupancy, clamp(hitP - vec3(eps.x, 0.0, 0.0), 0.0, 1.0)).r;
  float dy = texture(uOccupancy, clamp(hitP + vec3(0.0, eps.y, 0.0), 0.0, 1.0)).r
           - texture(uOccupancy, clamp(hitP - vec3(0.0, eps.y, 0.0), 0.0, 1.0)).r;
  float dz = texture(uOccupancy, clamp(hitP + vec3(0.0, 0.0, eps.z), 0.0, 1.0)).r
           - texture(uOccupancy, clamp(hitP - vec3(0.0, 0.0, eps.z), 0.0, 1.0)).r;
  vec3 nLocal = vec3(dx, dy, dz);
  if (length(nLocal) < 1e-4) nLocal = vec3(0.0, 1.0, 0.0);
  else nLocal = normalize(nLocal);

  if (onClipFace) {
    nLocal = normalize(mat3(uInverseModelMatrix) * uClipNormal);
  }

  vec3 nWorld = normalize(mat3(uModelMatrix) * nLocal);
  float light = 0.32 + 0.68 * max(dot(nWorld, normalize(vec3(0.35, 1.0, 0.25))), 0.0);
  // Cut face slightly brighter so solid interior reads clearly.
  if (onClipFace) light = 0.55 + 0.45 * light;
  gl_FragColor = vec4(uColor * light, uOpacity);
}
`;

const _cam = new THREE.Vector3();

function buildMaskMesh({
  id,
  level,
  dims,
  occupancyU8,
  minAr,
  maxAr,
  colorRgb,
  opacity = 1,
}) {
  const [nx, ny, nz] = dims;
  const expected = nx * ny * nz;
  if (!occupancyU8 || occupancyU8.length < expected) {
    throw new Error(`Volume ${id}: expected ${expected} voxels, got ${occupancyU8?.length || 0}`);
  }

  const src =
    occupancyU8.length === expected
      ? occupancyU8
      : new Uint8Array(occupancyU8.buffer, occupancyU8.byteOffset, expected);
  const data = new Uint8Array(src);
  // Three.js expects non-zero density as ~255 for RedFormat sampling as 0..1
  for (let i = 0; i < data.length; i++) {
    if (data[i] > 0 && data[i] < 128) data[i] = 255;
  }

  const tex = new THREE.Data3DTexture(data, nx, ny, nz);
  tex.format = THREE.RedFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;

  const size = [
    Math.max(maxAr[0] - minAr[0], 1e-4),
    Math.max(maxAr[1] - minAr[1], 1e-4),
    Math.max(maxAr[2] - minAr[2], 1e-4),
  ];
  const center = [
    0.5 * (minAr[0] + maxAr[0]),
    0.5 * (minAr[1] + maxAr[1]),
    0.5 * (minAr[2] + maxAr[2]),
  ];

  const color = new THREE.Color(colorRgb[0], colorRgb[1], colorRgb[2]);
  const uniforms = {
    uOccupancy: { value: tex },
    uDims: { value: new THREE.Vector3(nx, ny, nz) },
    uColor: { value: color },
    uOpacity: { value: opacity },
    uThreshold: { value: 0.25 },
    uClipEnabled: { value: 0 },
    uClipNormal: { value: new THREE.Vector3(0, 1, 0) },
    uClipConstant: { value: 0 },
    uModelMatrix: { value: new THREE.Matrix4() },
    uInverseModelMatrix: { value: new THREE.Matrix4() },
    uCameraWorld: { value: new THREE.Vector3() },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: false,
    depthWrite: true,
    side: THREE.BackSide,
  });

  const geo = new THREE.BoxGeometry(1, 1, 1);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.scale.set(size[0], size[1], size[2]);
  mesh.position.set(center[0], center[1], center[2]);
  mesh.name = id;
  mesh.userData.role = "vertebra_mask";
  mesh.userData.level = level;
  mesh.userData.isMaskVolume = true;
  mesh.userData.maskUniforms = uniforms;
  mesh.onBeforeRender = (_renderer, _scene, camera) => {
    uniforms.uModelMatrix.value.copy(mesh.matrixWorld);
    uniforms.uInverseModelMatrix.value.copy(mesh.matrixWorld).invert();
    // XR: use the active render camera (not the stale builtin cameraPosition).
    const cam = camera.isArrayCamera ? camera.cameras[0] : camera;
    cam.getWorldPosition(_cam);
    uniforms.uCameraWorld.value.copy(_cam);
  };
  mesh.renderOrder = 2;
  mesh.visible = true;
  return mesh;
}

function remapOccupancyLpsToAr(occupancyU8, nx, ny, nz, lpsToAr) {
  const r = lpsToAr || DEFAULT_LPS_TO_AR;
  const isDefault =
    r[0] === 1 && r[1] === 0 && r[2] === 0 &&
    r[3] === 0 && r[4] === 0 && r[5] === 1 &&
    r[6] === 0 && r[7] === -1 && r[8] === 0;
  if (!isDefault) return { data: occupancyU8, dims: [nx, ny, nz] };

  const anx = nx;
  const any = nz;
  const anz = ny;
  const out = new Uint8Array(anx * any * anz);
  for (let iz = 0; iz < nz; iz++) {
    for (let iy = 0; iy < ny; iy++) {
      for (let ix = 0; ix < nx; ix++) {
        const v = occupancyU8[ix + nx * (iy + ny * iz)];
        const ax = ix;
        const ay = iz;
        const az = ny - 1 - iy;
        out[ax + anx * (ay + any * az)] = v;
      }
    }
  }
  return { data: out, dims: [anx, any, anz] };
}

export function createMaskVolumeMesh(desc, occupancyU8, sceneCenterMm, lpsToAr = DEFAULT_LPS_TO_AR) {
  const [nx, ny, nz] = desc.dims;
  const [sx, sy, sz] = desc.spacingMm;
  const [ox, oy, oz] = desc.originMmLps;
  const c0 = [ox, oy, oz];
  const c1 = [ox + (nx - 1) * sx, oy + (ny - 1) * sy, oz + (nz - 1) * sz];
  const a0 = lpsPointToArMeters(c0[0], c0[1], c0[2], sceneCenterMm, lpsToAr);
  const a1 = lpsPointToArMeters(c1[0], c1[1], c1[2], sceneCenterMm, lpsToAr);
  const minA = [Math.min(a0[0], a1[0]), Math.min(a0[1], a1[1]), Math.min(a0[2], a1[2])];
  const maxA = [Math.max(a0[0], a1[0]), Math.max(a0[1], a1[1]), Math.max(a0[2], a1[2])];
  const remapped = remapOccupancyLpsToAr(occupancyU8, nx, ny, nz, lpsToAr);
  const rgba = desc.colorRgba || [0.86, 0.84, 0.8, 1];
  return buildMaskMesh({
    id: desc.id,
    level: desc.level,
    dims: remapped.dims,
    occupancyU8: remapped.data,
    minAr: minA,
    maxAr: maxA,
    colorRgb: rgba,
    opacity: 1,
  });
}

export function createMaskVolumeMeshFromArOccupancy({
  id,
  level,
  occupancy,
  dims,
  originAr,
  spacingAr,
  colorRgb = [0.86, 0.84, 0.8],
}) {
  const [nx, ny, nz] = dims;
  const maxAr = [
    originAr[0] + (nx - 1) * spacingAr[0],
    originAr[1] + (ny - 1) * spacingAr[1],
    originAr[2] + (nz - 1) * spacingAr[2],
  ];
  return buildMaskMesh({
    id,
    level,
    dims,
    occupancyU8: occupancy,
    minAr: originAr,
    maxAr,
    colorRgb,
    opacity: 1,
  });
}

/** Apply / clear world-space cut plane on all mask volume meshes under root. */
export function applyMaskVolumeCutPlane(root, cutPlane) {
  if (!root) return;
  root.traverse((child) => {
    if (!child.userData?.isMaskVolume || !child.userData.maskUniforms) return;
    const u = child.userData.maskUniforms;
    child.visible = true;
    if (!cutPlane || cutPlane.enabled !== true || cutPlane.clipAnatomy === false) {
      u.uClipEnabled.value = 0;
      return;
    }
    const data = root.userData?.bridge;
    const center = data?.sceneCenter || [0, 0, 0];
    const lpsToAr = data?.manifest?.lpsToAr || DEFAULT_LPS_TO_AR;
    const spineRoot = data?.spineRoot;
    const arPoint = lpsPointToArMeters(
      cutPlane.pointMm[0],
      cutPlane.pointMm[1],
      cutPlane.pointMm[2],
      center,
      lpsToAr,
    );
    const arN = lpsDirToAr(
      cutPlane.normalLps[0],
      cutPlane.normalLps[1],
      cutPlane.normalLps[2],
      lpsToAr,
    );
    const localP = new THREE.Vector3(arPoint[0], arPoint[1], arPoint[2]);
    const localN = new THREE.Vector3(arN[0], arN[1], arN[2]).normalize();
    const worldP = localP.clone();
    const worldN = localN.clone();
    if (spineRoot) {
      spineRoot.updateMatrixWorld(true);
      worldP.applyMatrix4(spineRoot.matrixWorld);
      const nm = new THREE.Matrix3().getNormalMatrix(spineRoot.matrixWorld);
      worldN.applyMatrix3(nm).normalize();
    }
    u.uClipNormal.value.copy(worldN);
    u.uClipConstant.value = -worldN.dot(worldP);
    u.uClipEnabled.value = 1;
  });
}
