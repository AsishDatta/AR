import * as THREE from "three";
import { createFingertipGlow } from "./fingertipGlow.js";

const LONG_PRESS_MS = 650;
const LONG_PRESS_MOVE_PX = 16;
const LONG_PRESS_MOVE_M = 0.03;
/** One full turn every 30 seconds. */
const AUTO_ROTATE_PERIOD_SEC = 1;
const WAVE_ROTATE_PER_PX = 0.01;
const WAVE_ROTATE_PER_M = 4.5;
/** XR gestures only respond within this distance of the model surface. */
const XR_GESTURE_REACH_M = 0.2;
/** Pinch hysteresis — enter tighter than exit so tip jitter does not drop the latch. */
const PINCH_ENTER_M = 0.020;
const PINCH_EXIT_M = 0.035;
/** Double-click window (desktop) to toggle rotate. */
const DOUBLE_TAP_MS = 550;
const WAVE_DEADZONE_M = 0.0025;
const JOINT_LOST_CLEAR_MS = 200;
const PINCH_HOLD_MS = 160;
const PINCH_MOVE_START_M = 0.018;

/**
 * Desktop: drag orbits the camera, wheel zooms it, right-drag pans the view.
 * The loaded model stays in place.
 * XR: right pinch = pan; left pinch = rotate (move) / hold still = auto-rotate.
 * XR gestures only work within 200 mm of the model.
 */
export class Manipulator {
  constructor({ modelAnchor, camera, domElement, onStatus, scene = null }) {
    this.modelAnchor = modelAnchor;
    this.camera = camera;
    this.domElement = domElement;
    this.onStatus = onStatus || (() => {});
    this.fingertipGlow = scene ? createFingertipGlow(scene) : null;

    this.raycaster = new THREE.Raycaster();
    this.pointerNdc = new THREE.Vector2();
    this.plane = new THREE.Plane();
    this.planeHit = new THREE.Vector3();
    this.tmp = new THREE.Vector3();
    this.tmp2 = new THREE.Vector3();
    this.tmp3 = new THREE.Vector3();
    this.q = new THREE.Quaternion();
    this.axis = new THREE.Vector3(0, 1, 0);

    /** @type {Map<number, { x: number, y: number }>} */
    this.pointers = new Map();
    this.gesture = null; // "pan" | "rotate" | null
    this.grabOffset = new THREE.Vector3();
    this.hasWorldAnchor = false;
    this.lastScreenX = 0;
    this.lastScreenY = 0;

    this.autoRotate = false;
    this.autoRotateStartedAt = 0;
    this.autoRotateBaseQuat = new THREE.Quaternion();
    this.suppressUntilRelease = false;
    this.hold = null; // { startMs, x, y } screen hold for auto-rotate
    this.pinchActive = new Map();
    /** @type {Map<string, { mode: string, lastPos: THREE.Vector3, holdStart: number, holdPos: THREE.Vector3 }>} */
    this.handState = new Map();

    /** Desktop: rotate stays off until a deliberate double-click. */
    this.rotateArmed = false;
    /** True for the pointer that completed the double-click (don't start rotate until next drag). */
    this.ignoreRotateOnThisPointer = false;
    this.lastPointerTapMs = 0;
    this.pointerDownMs = 0;
    this.pointerDownX = 0;
    this.pointerDownY = 0;
    this.rotateMoved = false;
    /** @type {Map<string, boolean>} pinch latch per hand (hysteresis) */
    this.pinchLatched = new Map();
    /** @type {Map<string, number>} last frame a hand had valid tip poses */
    this.handSeenMs = new Map();
    this._worldBox = new THREE.Box3();
    this._worldSize = new THREE.Vector3();
    this._worldCenter = new THREE.Vector3();

    /** Camera orbits this point. Zoom changes the distance; pan slides the point. */
    this.target = new THREE.Vector3();
    this.spherical = new THREE.Spherical();
    this.offset = new THREE.Vector3();
    this.minDistance = 0.2;
    this.maxDistance = 12;
    this.lastPinchDist = 0;

    this._onPointerDown = this.onPointerDown.bind(this);
    this._onPointerMove = this.onPointerMove.bind(this);
    this._onPointerUp = this.onPointerUp.bind(this);
    this._onWheel = this.onWheel.bind(this);
    this._onContextMenu = (e) => e.preventDefault();

    domElement.style.touchAction = "none";
    domElement.addEventListener("pointerdown", this._onPointerDown);
    window.addEventListener("pointermove", this._onPointerMove);
    window.addEventListener("pointerup", this._onPointerUp);
    window.addEventListener("pointercancel", this._onPointerUp);
    domElement.addEventListener("wheel", this._onWheel, { passive: false });
    domElement.addEventListener("contextmenu", this._onContextMenu);
    this._frameCamera();
  }

  dispose() {
    this.domElement.removeEventListener("pointerdown", this._onPointerDown);
    window.removeEventListener("pointermove", this._onPointerMove);
    window.removeEventListener("pointerup", this._onPointerUp);
    window.removeEventListener("pointercancel", this._onPointerUp);
    this.domElement.removeEventListener("wheel", this._onWheel);
    this.domElement.removeEventListener("contextmenu", this._onContextMenu);
    this.fingertipGlow?.dispose();
    this.fingertipGlow = null;
  }

  setModelAnchor(anchor) {
    this.modelAnchor = anchor;
  }

  /** Distance from a world-space point to the model surface (bbox), not local position. */
  _distanceToModel(worldPoint) {
    if (!this.modelAnchor) return Infinity;
    this.modelAnchor.updateWorldMatrix(true, false);
    this._worldBox.setFromObject(this.modelAnchor);
    if (this._worldBox.isEmpty()) {
      this.modelAnchor.getWorldPosition(this._worldCenter);
      return worldPoint.distanceTo(this._worldCenter);
    }
    this._worldBox.getCenter(this._worldCenter);
    this._worldBox.getSize(this._worldSize);
    const half = Math.max(this._worldSize.x, this._worldSize.y, this._worldSize.z) * 0.5;
    return Math.max(0, worldPoint.distanceTo(this._worldCenter) - half);
  }

  /** True when the point is within 200 mm of the model surface. */
  _isNearModel(worldPoint) {
    return this._distanceToModel(worldPoint) <= XR_GESTURE_REACH_M;
  }

  _handRole(handedness) {
    if (handedness === "left") return "rotate";
    if (handedness === "right") return "pan";
    return null;
  }

  _isPinching(distance, key) {
    const was = this.pinchLatched.get(key) === true;
    const next = was ? distance < PINCH_EXIT_M : distance < PINCH_ENTER_M;
    this.pinchLatched.set(key, next);
    return next;
  }

  _clearHandTracking(key) {
    const prev = this.pinchActive.get(key);
    if (prev?.active && prev.mode === "pan") this.endGrab();
    this.pinchActive.delete(key);
    this.handState.delete(key);
    this.pinchLatched.delete(key);
    this.handSeenMs.delete(key);
  }

  stopAutoRotate() {
    if (!this.autoRotate) return;
    this.autoRotate = false;
    this.onStatus("Auto-rotate stopped");
  }

  startAutoRotate() {
    this.autoRotate = true;
    this.autoRotateStartedAt = performance.now();
    this.autoRotateBaseQuat.copy(this.modelAnchor.quaternion);
    this.gesture = null;
    this.hasWorldAnchor = false;
    this.hold = null;
    this.handState.clear();
    this.suppressUntilRelease = true;
    this.onStatus("Auto-rotating — release / tap once to stop");
  }

  _armRotate(reason) {
    this.rotateArmed = true;
    this.onStatus(reason || "Rotate ON — drag to rotate");
  }

  _disarmRotate(reason) {
    this.rotateArmed = false;
    this.handState.clear();
    if (reason) this.onStatus(reason);
  }

  /** Desktop double-click toggles armed rotate on or off. */
  _toggleRotate(onReason, offReason) {
    if (this.rotateArmed) {
      this._disarmRotate(offReason || "Rotate OFF — double-click to turn on");
      return false;
    }
    this._armRotate(onReason || "Rotate ON — drag to rotate");
    return true;
  }

  _applyHandOrbit(from, to) {
    const delta = to.clone().sub(from);
    const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion);
    camRight.y = 0;
    if (camRight.lengthSq() > 1e-6) camRight.normalize();
    const camUp = new THREE.Vector3(0, 1, 0);
    const lateral = delta.dot(camRight);
    const vertical = delta.dot(camUp);
    if (Math.abs(lateral) > WAVE_DEADZONE_M || Math.abs(vertical) > WAVE_DEADZONE_M) {
      this._applyOrbit(lateral * WAVE_ROTATE_PER_M, -vertical * WAVE_ROTATE_PER_M);
      return true;
    }
    return false;
  }

  update(_dtMs = 16) {
    this._checkScreenHold();
    if (this.autoRotate && this.modelAnchor) {
      // Absolute time-based yaw keeps motion smooth even if frames hitch.
      const elapsedSec = (performance.now() - this.autoRotateStartedAt) / 1000;
      const angle = ((elapsedSec % AUTO_ROTATE_PERIOD_SEC) / AUTO_ROTATE_PERIOD_SEC) * Math.PI * 2;
      this.q.setFromAxisAngle(this.axis.set(0, 1, 0), angle);
      this.modelAnchor.quaternion.copy(this.autoRotateBaseQuat).premultiply(this.q);
    }
  }

  hitModel(origin, direction) {
    this.raycaster.set(origin, direction);
    const hits = this.raycaster.intersectObject(this.modelAnchor, true);
    return hits.length ? hits[0] : null;
  }

  _idleHint() {
    return "Drag to rotate · scroll to zoom · right-drag to pan";
  }

  /** Aim the camera at the model and remember that orbit. */
  _frameCamera() {
    if (!this.modelAnchor || !this.camera) return;
    this.modelAnchor.updateWorldMatrix(true, false);
    this.modelAnchor.getWorldPosition(this.target);
    this.offset.copy(this.camera.position).sub(this.target);
    if (this.offset.lengthSq() < 1e-8) this.offset.set(0, 0.25, 1.35);
    this.spherical.setFromVector3(this.offset);
    this._updateCamera();
  }

  _updateCamera() {
    const eps = 0.08;
    this.spherical.phi = Math.max(eps, Math.min(Math.PI - eps, this.spherical.phi));
    this.spherical.radius = THREE.MathUtils.clamp(
      this.spherical.radius,
      this.minDistance,
      this.maxDistance,
    );
    this.offset.setFromSpherical(this.spherical);
    this.camera.position.copy(this.target).add(this.offset);
    this.camera.lookAt(this.target);
  }

  _orbitCamera(dx, dy) {
    const speed = 0.005;
    this.spherical.theta -= dx * speed;
    this.spherical.phi -= dy * speed;
    this._updateCamera();
  }

  _panCamera(dx, dy) {
    const distance = Math.max(this.spherical.radius, 0.2);
    const scale = distance * 0.00115;
    this.camera.updateMatrixWorld();
    this.tmp.setFromMatrixColumn(this.camera.matrix, 0);
    this.tmp2.setFromMatrixColumn(this.camera.matrix, 1);
    this.target.addScaledVector(this.tmp, -dx * scale);
    this.target.addScaledVector(this.tmp2, dy * scale);
    this._updateCamera();
  }

  _zoomCamera(factor) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    this.spherical.radius *= factor;
    this._updateCamera();
  }

  _pinchDistance() {
    const pts = [...this.pointers.values()];
    if (pts.length < 2) return 0;
    return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }

  onWheel(e) {
    e.preventDefault();
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16;
    else if (e.deltaMode === 2) dy *= this.domElement.clientHeight || 100;
    this._zoomCamera(Math.exp(dy * 0.0012));
  }

  _rect() {
    return this.domElement.getBoundingClientRect();
  }

  _centroid() {
    let x = 0;
    let y = 0;
    for (const p of this.pointers.values()) {
      x += p.x;
      y += p.y;
    }
    const n = this.pointers.size || 1;
    return { x: x / n, y: y / n };
  }

  _toNdc(clientX, clientY, rect = this._rect()) {
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    return this.pointerNdc;
  }

  _screenToWorldOnModelPlane(clientX, clientY) {
    const rect = this._rect();
    this._toNdc(clientX, clientY, rect);
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    if (!this.hasWorldAnchor) {
      const hit = this.hitModel(this.raycaster.ray.origin, this.raycaster.ray.direction);
      const anchor = hit?.point ?? this.modelAnchor.getWorldPosition(this.tmp).clone();
      this.plane.setFromNormalAndCoplanarPoint(
        this.camera.getWorldDirection(this.tmp2).negate(),
        anchor,
      );
      this.hasWorldAnchor = true;
    }
    if (this.raycaster.ray.intersectPlane(this.plane, this.planeHit)) {
      return this.planeHit.clone();
    }
    return null;
  }

  /**
   * Orbit-style object rotation:
   * yaw  = left/right (world Y)
   * pitch = up/down (camera right axis)
   */
  _applyOrbit(yawDelta, pitchDelta = 0) {
    if (Math.abs(yawDelta) > 1e-6) {
      this.q.setFromAxisAngle(this.axis.set(0, 1, 0), yawDelta);
      this.modelAnchor.quaternion.premultiply(this.q);
    }
    if (Math.abs(pitchDelta) > 1e-6) {
      const right = this.tmp.set(1, 0, 0).applyQuaternion(this.camera.quaternion);
      if (right.lengthSq() > 1e-8) {
        right.normalize();
        this.q.setFromAxisAngle(right, pitchDelta);
        this.modelAnchor.quaternion.premultiply(this.q);
      }
    }
  }

  /** One finger / left button orbits. Right or middle button pans. Two fingers pinch-zoom and pan. */
  _desiredGesture() {
    const n = this.pointers.size;
    if (n <= 0) return null;
    if (n >= 2) return "pinch";
    const p = this.pointers.values().next().value;
    if (p?.button === 1 || p?.button === 2) return "pan";
    return "rotate";
  }

  _beginGesture(kind) {
    this.stopAutoRotate();
    this.gesture = kind;
    this.hasWorldAnchor = false;
    this.hold = null;
    const c = this._centroid();
    this.lastScreenX = c.x;
    this.lastScreenY = c.y;
    this.lastPinchDist = kind === "pinch" ? this._pinchDistance() : 0;
  }

  _applyGesture() {
    if (!this.gesture) return;
    const c = this._centroid();
    const dx = c.x - this.lastScreenX;
    const dy = c.y - this.lastScreenY;
    this.lastScreenX = c.x;
    this.lastScreenY = c.y;

    if (this.gesture === "rotate") {
      this._orbitCamera(dx, dy);
      return;
    }
    if (this.gesture === "pan") {
      this._panCamera(dx, dy);
      return;
    }
    if (this.gesture === "pinch") {
      this._panCamera(dx, dy);
      const dist = this._pinchDistance();
      if (this.lastPinchDist > 8 && dist > 8) this._zoomCamera(this.lastPinchDist / dist);
      this.lastPinchDist = dist;
    }
  }

  _checkScreenHold() {
    if (!this.hold || this.gesture !== "rotate" || this.pointers.size !== 1 || this.autoRotate) return;
    const c = this._centroid();
    const moved = Math.hypot(c.x - this.hold.x, c.y - this.hold.y);
    if (moved > LONG_PRESS_MOVE_PX) {
      this.hold = { startMs: performance.now(), x: c.x, y: c.y };
      return;
    }
    if (performance.now() - this.hold.startMs >= LONG_PRESS_MS) {
      this.startAutoRotate();
    }
  }

  _syncGestureFromPointers() {
    const desired = this._desiredGesture();
    if (!desired) {
      this.gesture = null;
      this.hasWorldAnchor = false;
      this.hold = null;
      return;
    }
    if (this.gesture !== desired) this._beginGesture(desired);
  }

  onPointerDown(e) {
    if (e.pointerType === "mouse" && e.button > 2) return;
    if (this.suppressUntilRelease) return;
    if (this.autoRotate) this.stopAutoRotate();

    this.pointerDownMs = performance.now();
    this.pointerDownX = e.clientX;
    this.pointerDownY = e.clientY;
    this.domElement.setPointerCapture?.(e.pointerId);
    this.pointers.set(e.pointerId, {
      x: e.clientX,
      y: e.clientY,
      button: e.button,
      type: e.pointerType,
    });
    e.preventDefault();
    this._syncGestureFromPointers();
  }

  onPointerMove(e) {
    const prev = this.pointers.get(e.pointerId);
    if (!prev) return;
    if (this.suppressUntilRelease || this.autoRotate) {
      this.pointers.set(e.pointerId, { ...prev, x: e.clientX, y: e.clientY });
      return;
    }
    this.pointers.set(e.pointerId, { ...prev, x: e.clientX, y: e.clientY });
    this._syncGestureFromPointers();
    this._applyGesture();
  }

  onPointerUp(e) {
    if (!this.pointers.has(e.pointerId)) return;
    const wasRotate = this.gesture === "rotate";
    const downMs = this.pointerDownMs;
    const tapMoved = Math.hypot(e.clientX - this.pointerDownX, e.clientY - this.pointerDownY);
    this.pointers.delete(e.pointerId);
    try {
      this.domElement.releasePointerCapture?.(e.pointerId);
    } catch {
      /* ignore */
    }
    if (this.pointers.size === 0) {
      this.gesture = null;
      this.hasWorldAnchor = false;
      this.hold = null;
      this.suppressUntilRelease = false;
      this.ignoreRotateOnThisPointer = false;
      const now = performance.now();
      const quickTap = now - downMs < DOUBLE_TAP_MS && tapMoved < LONG_PRESS_MOVE_PX;
      if (quickTap && !this.autoRotate && !wasRotate) {
        // First click of a double-click sequence (ignore the completing toggle click).
        if (!this.ignoreRotateOnThisPointer) this.lastPointerTapMs = now;
      }
      this.rotateMoved = false;
    } else if (!this.suppressUntilRelease && !this.autoRotate) {
      this._syncGestureFromPointers();
    }
  }

  // --- WebXR (AR session is commented out in main.js; these handlers are unused) ---
  beginGrab(worldPoint) {
    this.stopAutoRotate();
    this.gesture = "pan";
    this.hasWorldAnchor = true;
    this.grabOffset.copy(this.modelAnchor.position).sub(worldPoint);
    this.plane.setFromNormalAndCoplanarPoint(
      this.camera.getWorldDirection(this.tmp).negate(),
      worldPoint,
    );
    this.onStatus("Panning (right pinch)");
  }

  endGrab() {
    this.gesture = null;
    this.hasWorldAnchor = false;
    if (!this.autoRotate) this.onStatus(this._idleHint());
  }

  updateGrab(worldPoint) {
    this.modelAnchor.position.copy(worldPoint).add(this.grabOffset);
  }

  beginRotatePinch(worldPoint) {
    this.stopAutoRotate();
    // Keep an active right-hand pan gesture intact if both hands are in use.
    if (this.gesture !== "pan") this.gesture = "rotate";
    this.onStatus("Rotating (left pinch) — hold still for auto-rotate");
    return {
      active: true,
      mode: "rotate",
      lastPos: worldPoint.clone(),
      holdStart: performance.now(),
      holdPos: worldPoint.clone(),
    };
  }

  updateRotatePinch(prev, worldPoint) {
    if (!prev?.active || prev.mode !== "rotate") return prev;
    const moved = this._applyHandOrbit(prev.lastPos, worldPoint);
    prev.lastPos.copy(worldPoint);
    if (moved || worldPoint.distanceTo(prev.holdPos) > LONG_PRESS_MOVE_M) {
      prev.holdStart = performance.now();
      prev.holdPos.copy(worldPoint);
    } else if (!this.autoRotate && performance.now() - prev.holdStart >= LONG_PRESS_MS) {
      this.startAutoRotate();
      return { active: false, mode: "rotate", autoStarted: true };
    }
    return prev;
  }

  /**
   * @param {XRFrame} frame
   * @param {XRReferenceSpace} refSpace
   * @param {XRSession} session
   */
  updateXR(frame, refSpace, session) {
    if (!session) {
      this.fingertipGlow?.hideAll();
      return;
    }
    const activeGlowHands = [];
    const seenKeys = new Set();
    const now = performance.now();
    for (const source of session.inputSources) {
      if (source.hand) {
        const key = source.handedness || "none";
        seenKeys.add(key);
        this.updateHand(frame, refSpace, source, activeGlowHands);
      } else if (source.gripSpace) {
        const key = source.handedness || "none";
        seenKeys.add(key);
        this.updateController(frame, refSpace, source);
      }
    }
    // Drop latch/grab if a hand disappears or joints stay missing.
    const tracked = new Set([...this.pinchActive.keys(), ...this.handSeenMs.keys()]);
    for (const key of tracked) {
      if (!seenKeys.has(key)) {
        this._clearHandTracking(key);
        continue;
      }
      const last = this.handSeenMs.get(key) || 0;
      if (now - last > JOINT_LOST_CLEAR_MS) this._clearHandTracking(key);
    }
    this.fingertipGlow?.hideAllExcept(activeGlowHands);
  }

  /**
   * Shared pinch / trigger path for XR hands and controllers.
   * Left = rotate, right = pan. Only active within 200 mm of the model.
   */
  _updatePinchGesture(key, role, mid, pinching) {
    const near = this._isNearModel(mid);
    const prev = this.pinchActive.get(key);

    if (!near) {
      if (prev?.active && prev.mode === "pan") this.endGrab();
      else if (prev?.active && prev.mode === "rotate") {
        if (this.gesture === "rotate") this.gesture = null;
        if (!this.autoRotate) this.onStatus(this._idleHint());
      }
      this.pinchActive.delete(key);
      this.handState.delete(key);
      return;
    }

    if (!role) return;

    if (pinching && !prev) {
      this.handState.delete(key);
      this.pinchActive.set(key, {
        active: false,
        pending: true,
        mode: role,
        startMs: performance.now(),
        startMid: mid.clone(),
      });
      return;
    }

    if (pinching && prev?.pending) {
      const held = performance.now() - prev.startMs;
      const moved = mid.distanceTo(prev.startMid);
      if (held >= PINCH_HOLD_MS || moved > PINCH_MOVE_START_M) {
        if (role === "pan") {
          this.beginGrab(mid);
          this.pinchActive.set(key, { active: true, mode: "pan" });
        } else {
          this.pinchActive.set(key, this.beginRotatePinch(mid));
        }
      }
      return;
    }

    if (pinching && prev?.active) {
      if (prev.mode === "pan") {
        this.updateGrab(mid);
        return;
      }
      const next = this.updateRotatePinch(prev, mid);
      if (next?.autoStarted) this.pinchActive.delete(key);
      else this.pinchActive.set(key, next);
      return;
    }

    if (!pinching && prev) {
      if (prev.active && prev.mode === "pan") this.endGrab();
      else if (prev.active && prev.mode === "rotate") {
        if (this.gesture === "rotate") this.gesture = null;
        if (!this.autoRotate) this.onStatus(this._idleHint());
      }
      this.pinchActive.delete(key);
    }
  }

  updateHand(frame, refSpace, source, activeGlowHands = null) {
    const hand = source.hand;
    const tipJoint = hand.get("index-finger-tip");
    const thumbJoint = hand.get("thumb-tip");
    if (!tipJoint || !thumbJoint) return;

    const tipPose = frame.getJointPose(tipJoint, refSpace);
    const thumbPose = frame.getJointPose(thumbJoint, refSpace);
    if (!tipPose || !thumbPose) return;

    const tip = this.tmp.set(
      tipPose.transform.position.x,
      tipPose.transform.position.y,
      tipPose.transform.position.z,
    );
    const thumb = this.tmp2.set(
      thumbPose.transform.position.x,
      thumbPose.transform.position.y,
      thumbPose.transform.position.z,
    );
    const key = source.handedness || "none";
    this.handSeenMs.set(key, performance.now());
    const pinchDist = tip.distanceTo(thumb);
    const pinching = this._isPinching(pinchDist, key);
    const tipWorld = tip.clone();
    activeGlowHands?.push(key);
    this.fingertipGlow?.update(key, tipWorld, pinching);

    const mid = tip.clone().add(thumb).multiplyScalar(0.5);
    this._updatePinchGesture(key, this._handRole(key), mid, pinching);
  }

  updateController(frame, refSpace, source) {
    const pose = frame.getPose(source.gripSpace, refSpace);
    if (!pose) return;
    const pos = this.tmp.set(
      pose.transform.position.x,
      pose.transform.position.y,
      pose.transform.position.z,
    ).clone();
    const key = source.handedness || "none";
    this.handSeenMs.set(key, performance.now());
    const pressed = !!source.gamepad?.buttons?.[0]?.pressed;
    this._updatePinchGesture(key, this._handRole(key), pos, pressed);
  }
}
