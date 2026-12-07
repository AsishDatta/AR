import * as THREE from "three";
import { bridgeProxyUrl, lpsPointToArMeters } from "./contract.js";
import { parseCutPlane } from "./cutPlane.js";

const POSE_POLL_MS = 20; // ~50 Hz — ar_web_receiver_connection-2.md

/**
 * LPS tool rotation (row-major 3×3) → AR quaternion.
 * Same as Living `LpsArTransform.lpsRotToArQuaternion` (R_ar = M · R_lps · Mᵀ).
 */
export function lpsRotToArQuaternion(r, out = new THREE.Quaternion()) {
  const m00 = r[0];
  const m01 = r[2];
  const m02 = -r[1];
  const m10 = r[6];
  const m11 = r[8];
  const m12 = -r[7];
  const m20 = -r[3];
  const m21 = -r[5];
  const m22 = r[4];
  const mat = new THREE.Matrix4().set(
    m00, m01, m02, 0,
    m10, m11, m12, 0,
    m20, m21, m22, 0,
    0, 0, 0, 1,
  );
  return out.setFromRotationMatrix(mat);
}

/** Fail-closed rules from ar_web_receiver_connection-2.md §4. */
export function poseJsonIsLive(p) {
  if (!p || typeof p !== "object") return false;
  if (p.live_displayable === false || p.tool_visible === false) return false;
  if ((Number(p.flags) & 0x0008) !== 0) return false; // STALE
  const age = Number(p.age_ms);
  const staleTo = Number(p.stale_timeout_ms);
  if (Number.isFinite(age) && Number.isFinite(staleTo) && age > staleTo) return false;
  const conf = Number(p.confidence);
  if (!Number.isFinite(conf) || conf <= 0) return false;
  return true;
}

function normalizePoseJson(p) {
  const tip = Array.isArray(p.tip_mm) ? p.tip_mm.map(Number) : null;
  const rotation = Array.isArray(p.rotation_world) ? p.rotation_world.map(Number) : null;
  const usable =
    poseJsonIsLive(p) &&
    tip?.length === 3 &&
    rotation?.length === 9 &&
    tip.every(Number.isFinite) &&
    rotation.every(Number.isFinite);
  const sceneVersion = Number(p.scene_version);
  return {
    tipMm: tip || [0, 0, 0],
    rotation: rotation || [1, 0, 0, 0, 1, 0, 0, 0, 1],
    flags: Number(p.flags) || 0,
    confidence: Number(p.confidence) || 0,
    sceneVersion: Number.isFinite(sceneVersion) ? sceneVersion : undefined,
    toolMeshSig: p.tool_mesh_sig != null ? String(p.tool_mesh_sig) : "",
    cutPlane: parseCutPlane(p.cut_plane),
    usable,
    reason: usable ? null : "Not live-displayable",
    source: "http",
  };
}

/**
 * Web receiver pose path (ar_web_receiver_connection-2.md):
 *   poll GET /pose.json (~30–60 Hz)
 * Tip +/- is detected on this same poll via scene_version / tool_mesh_sig
 * (not a slow /health poll). Falls back to UDP WebSocket if /pose.json 404s.
 */
export class PoseStream {
  constructor({ onPose, onStatus } = {}) {
    this.onPose = onPose || (() => {});
    this.onStatus = onStatus || (() => {});
    this.host = "";
    this.port = 8765;
    this.token = "";
    this.udpPort = 8766;
    this.lastPose = null;
    this._mode = null; // "http" | "udp"
    this._poseTimer = null;
    this._ws = null;
    this._stopped = true;
    this._httpFailStreak = 0;
    this._liveAnnounced = false;
    this._poseInFlight = false;
  }

  connect({ host, port = 8765, udpPort = 8766, token }) {
    this.disconnect();
    this.host = String(host || "").trim();
    this.port = Number(port) || 8765;
    this.udpPort = Number(udpPort) || 8766;
    this.token = String(token || "").trim();
    this._stopped = false;
    this._httpFailStreak = 0;
    this._liveAnnounced = false;
    this.onStatus("connecting", "Polling /pose.json…", {});
    this._startHttp();
  }

  disconnect() {
    this._stopped = true;
    this.lastPose = null;
    clearInterval(this._poseTimer);
    this._poseTimer = null;
    this._closeWs();
    this._mode = null;
  }

  async _fetchJson(path) {
    const url = bridgeProxyUrl(this.host, this.port, path);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${this.token}` },
      cache: "no-store",
    });
    if (!res.ok) {
      const err = new Error(`${path} → HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  _startHttp() {
    clearInterval(this._poseTimer);
    this._mode = "http";
    this._poseTimer = setInterval(() => {
      this._pollPose().catch(() => {});
    }, POSE_POLL_MS);
    this._pollPose().catch(() => {});
  }

  async _pollPose() {
    if (this._stopped || this._mode !== "http" || this._poseInFlight) return;
    this._poseInFlight = true;
    try {
      const raw = await this._fetchJson("/pose.json");
      this._httpFailStreak = 0;
      const pose = normalizePoseJson(raw);
      this.lastPose = pose;
      if (!this._liveAnnounced) {
        this._liveAnnounced = true;
        this.onStatus("live", "Pose via /pose.json", {
          sceneVersion: pose.sceneVersion,
          toolMeshSig: pose.toolMeshSig,
        });
      }
      this.onPose(pose);
    } catch (err) {
      this._httpFailStreak += 1;
      if (err.status === 404 || this._httpFailStreak >= 8) {
        this._switchToUdp(`HTTP pose unavailable (${err.message || err})`);
      }
    } finally {
      this._poseInFlight = false;
    }
  }

  _switchToUdp(reason) {
    if (this._stopped || this._mode === "udp") return;
    clearInterval(this._poseTimer);
    this._poseTimer = null;
    this._mode = "udp";
    this._liveAnnounced = false;
    this.onStatus("connecting", `${reason} · UDP relay…`, {});
    this._openUdp();
  }

  _closeWs() {
    const ws = this._ws;
    this._ws = null;
    if (!ws) return;
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "unsubscribe" }));
      }
      ws.close();
    } catch {
      /* ignore */
    }
  }

  _openUdp() {
    this._closeWs();
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${location.host}/api/bridge-pose`;
    const ws = new WebSocket(url);
    this._ws = ws;

    ws.addEventListener("open", () => {
      if (this._ws !== ws || this._stopped) return;
      ws.send(
        JSON.stringify({
          type: "subscribe",
          host: this.host,
          udpPort: this.udpPort,
          token: this.token,
        }),
      );
    });

    ws.addEventListener("message", (ev) => {
      if (this._ws !== ws || this._stopped) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === "status") {
        this.onStatus(msg.state, msg.message || "", msg);
        if (msg.state === "stale" || msg.state === "error") this.onPose(null);
        return;
      }
      if (msg.type === "pose") {
        // UDP has scene_version but not tool_mesh_sig — scene bump still triggers reload.
        this.lastPose = {
          ...msg,
          toolMeshSig: msg.toolMeshSig || "",
        };
        this.onPose(this.lastPose);
      }
    });

    ws.addEventListener("close", () => {
      if (this._ws === ws) {
        this._ws = null;
        this.onStatus("closed", "Pose stream closed");
        this.onPose(null);
      }
    });

    ws.addEventListener("error", () => {
      this.onStatus("error", "Pose WebSocket failed");
    });
  }
}

/**
 * Apply live tip + rotation to the shared ToolRoot (all role=tool children inherit it).
 */
export function applyToolPose(toolRoot, pose, sceneCenterMm, lpsToAr) {
  if (!toolRoot) return;
  if (!pose || !pose.usable) {
    toolRoot.visible = false;
    return;
  }
  const tip = lpsPointToArMeters(
    pose.tipMm[0],
    pose.tipMm[1],
    pose.tipMm[2],
    sceneCenterMm,
    lpsToAr,
  );
  toolRoot.position.set(tip[0], tip[1], tip[2]);
  lpsRotToArQuaternion(pose.rotation, toolRoot.quaternion);
  toolRoot.visible = true;
}
