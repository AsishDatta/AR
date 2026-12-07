import * as THREE from "three";

/** Matches Living `clamp_tool_extension_mm` (±150 mm). */
export const EXT_MIN_MM = -150;
export const EXT_MAX_MM = 150;
export const EXT_STEP_MM = 5;
export const TRAJ_LENGTH_MM = 120;

const SHAFT_DIAMETER_MM = 4;
const TIP_CONE_MM = 10;
const TRAJ_RADIUS_MM = 0.55;
const TRAJ_DASH_MM = 6;
const TRAJ_GAP_MM = 4;

const COLOR_EXT = new THREE.Color(0.12, 0.92, 0.28);
const COLOR_WARN = new THREE.Color(1.0, 0.25, 0.25);
const COLOR_TRAJ = new THREE.Color(0.15, 0.45, 1.0);

/**
 * Client-owned tip look-ahead (ar_web_receiver_connection.md tool_ext / tool_traj).
 * Built in tip-local AR metres: LPS +Z → AR +Y via recommended Lps→Ar.
 * Does not depend on Windows +/- or server tool_ext_0 / tool_traj_0.
 */
export class TipExtender {
  constructor({ mmToMeters = 0.001 } = {}) {
    this.mmToMeters = mmToMeters;
    this.extensionMm = 0;
    this.warnMm = null;
    this.group = new THREE.Group();
    this.group.name = "tipLookAhead";
    this._rebuild();
  }

  clamp(mm) {
    const n = Number(mm);
    if (!Number.isFinite(n)) return 0;
    return Math.min(EXT_MAX_MM, Math.max(EXT_MIN_MM, n));
  }

  setExtensionMm(mm) {
    const next = this.clamp(mm);
    if (next === this.extensionMm) return this.extensionMm;
    this.extensionMm = next;
    this._rebuild();
    return this.extensionMm;
  }

  nudge(deltaMm) {
    return this.setExtensionMm(this.extensionMm + deltaMm);
  }

  dispose() {
    this._clear();
  }

  _clear() {
    while (this.group.children.length) {
      const child = this.group.children[0];
      this.group.remove(child);
      child.geometry?.dispose?.();
      if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose?.());
      else child.material?.dispose?.();
    }
  }

  _mat(color, opacity = 0.95) {
    return new THREE.MeshStandardMaterial({
      color,
      metalness: 0.05,
      roughness: 0.45,
      transparent: opacity < 0.999,
      opacity,
      depthWrite: opacity >= 0.999,
      side: THREE.DoubleSide,
    });
  }

  /** Place a Y-aligned solid from y0→y1 (metres, tip-local AR). */
  _addShaft(y0, y1, radiusM, color, opacity = 0.95) {
    const h = Math.abs(y1 - y0);
    if (h < 1e-6) return;
    const geo = new THREE.CylinderGeometry(radiusM, radiusM, h, 10, 1, false);
    const mesh = new THREE.Mesh(geo, this._mat(color, opacity));
    mesh.position.y = (y0 + y1) * 0.5;
    this.group.add(mesh);
  }

  _addCone(yBase, heightM, radiusM, color, opacity = 0.95) {
    if (Math.abs(heightM) < 1e-6) return;
    const geo = new THREE.ConeGeometry(radiusM, Math.abs(heightM), 10);
    const mesh = new THREE.Mesh(geo, this._mat(color, opacity));
    // Cone default: tip +Y from center; flip if extending negative.
    const sign = heightM >= 0 ? 1 : -1;
    mesh.scale.y = sign;
    mesh.position.y = yBase + heightM * 0.5;
    this.group.add(mesh);
  }

  _rebuild() {
    this._clear();
    const s = this.mmToMeters;
    const length = Math.abs(this.extensionMm);

    if (length < 1e-6) {
      // Blue dashed look-ahead when extension = 0 (tool_traj_0 equivalent).
      const r = TRAJ_RADIUS_MM * s;
      let y = 0;
      const end = TRAJ_LENGTH_MM * s;
      while (y < end - 1e-6) {
        const y1 = Math.min(y + TRAJ_DASH_MM * s, end);
        this._addShaft(y, y1, r, COLOR_TRAJ, 0.95);
        y = y1 + TRAJ_GAP_MM * s;
      }
      return;
    }

    // Green (or red if negative) virtual tip extension cylinder + cone.
    const isNeg = this.extensionMm < 0;
    const color = isNeg ? COLOR_WARN : COLOR_EXT;
    const dir = isNeg ? -1 : 1;
    const shaftR = (SHAFT_DIAMETER_MM * 0.5) * s;
    const coneH = Math.min(TIP_CONE_MM, length) * s * dir;
    const shaftLen = (length * s) - Math.abs(coneH);
    if (shaftLen > 1e-6) {
      this._addShaft(0, dir * shaftLen, shaftR, color, 0.95);
    }
    const coneBase = dir * Math.max(0, shaftLen);
    this._addCone(coneBase, coneH, shaftR * 1.35, color, 0.95);
  }
}

/** Manifest tool ids that the client replaces with TipExtender. */
export function isServerLookAheadMesh(id) {
  const s = String(id || "");
  return s === "tool_ext_0" || s === "tool_traj_0" || /^tool_ext_\d+$/.test(s) || /^tool_traj_\d+$/.test(s);
}
