import dgram from "node:dgram";
import { WebSocketServer } from "ws";
import { isLanHost } from "../src/bridge/contract.js";
import {
  decodeAck,
  decodePose,
  encodeBye,
  encodeHello,
  poseUnusableReason,
} from "./poseProtocol.js";

const HELLO_INTERVAL_MS = 2000;
const HELLO_FAST_MS = 500;
const STALE_MS = 500;

/**
 * One browser client ↔ one UDP registration on the hologram bridge.
 */
class PoseSession {
  constructor(ws, msg) {
    this.ws = ws;
    this.host = String(msg.host || "").trim();
    this.udpPort = Number(msg.udpPort) || 8766;
    this.token = String(msg.token || "").trim();
    this.socket = null;
    this.helloTimer = null;
    this.watchTimer = null;
    this.ackSeen = false;
    this.lastSeq = -1;
    this.lastSceneVersion = -1;
    this.lastRx = 0;
    this.closed = false;
  }

  start() {
    if (!isLanHost(this.host) || !this.token) {
      this.send({ type: "status", state: "error", message: "Invalid host or token." });
      this.ws.close();
      return;
    }
    if (!Number.isInteger(this.udpPort) || this.udpPort < 1 || this.udpPort > 65535) {
      this.send({ type: "status", state: "error", message: "Invalid UDP port." });
      this.ws.close();
      return;
    }

    this.socket = dgram.createSocket("udp4");
    this.socket.on("message", (msg) => this.onDatagram(msg));
    this.socket.on("error", (err) => {
      this.send({ type: "status", state: "error", message: `UDP error: ${err.message}` });
    });

    this.send({
      type: "status",
      state: "connecting",
      message: `UDP HELLO → ${this.host}:${this.udpPort}`,
    });
    this.sendHello();
    this.scheduleHello();
    this.watchTimer = setInterval(() => this.checkStale(), 100);
  }

  send(obj) {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  sendHello() {
    if (this.closed || !this.socket) return;
    try {
      this.socket.send(encodeHello(this.token), this.udpPort, this.host);
    } catch (err) {
      this.send({ type: "status", state: "error", message: err.message });
    }
  }

  scheduleHello() {
    clearInterval(this.helloTimer);
    const ms = this.ackSeen ? HELLO_INTERVAL_MS : HELLO_FAST_MS;
    this.helloTimer = setInterval(() => this.sendHello(), ms);
  }

  onDatagram(msg) {
    if (this.closed) return;
    const ack = decodeAck(msg);
    if (ack) {
      if (ack.status !== 0) {
        this.send({ type: "status", state: "error", message: "Wrong pairing token (UDP)." });
        return;
      }
      const sceneChanged = this.lastSceneVersion >= 0 && ack.sceneVersion !== this.lastSceneVersion;
      this.lastSceneVersion = ack.sceneVersion;
      if (!this.ackSeen) {
        this.ackSeen = true;
        this.scheduleHello();
        this.send({
          type: "status",
          state: "live",
          message: `Paired · scene v${ack.sceneVersion}`,
          sceneVersion: ack.sceneVersion,
        });
      } else if (sceneChanged) {
        // Tip +/- re-export bumps scene_version — client must reload tool_ext / tool_traj.
        this.send({
          type: "status",
          state: "live",
          message: `Scene updated · v${ack.sceneVersion}`,
          sceneVersion: ack.sceneVersion,
        });
      }
      return;
    }

    const pose = decodePose(msg);
    if (!pose) return;
    if (this.lastSeq >= 0 && pose.seq <= this.lastSeq && this.lastSeq - pose.seq < 1000) return;
    this.lastSeq = pose.seq;
    this.lastRx = Date.now();

    const reason = poseUnusableReason(pose);
    this.send({
      type: "pose",
      seq: pose.seq,
      flags: pose.flags,
      sceneVersion: pose.sceneVersion,
      confidence: pose.confidence,
      tipMm: pose.tipMm,
      rotation: pose.rotation,
      usable: reason == null,
      reason: reason || null,
      rxMs: this.lastRx,
    });
  }

  checkStale() {
    if (!this.ackSeen || !this.lastRx) return;
    if (Date.now() - this.lastRx > STALE_MS) {
      this.send({ type: "status", state: "stale", message: "No pose data from host." });
      this.lastRx = 0;
    }
  }

  stop() {
    this.closed = true;
    clearInterval(this.helloTimer);
    clearInterval(this.watchTimer);
    if (this.socket) {
      try {
        this.socket.send(encodeBye(), this.udpPort, this.host);
      } catch {
        /* ignore */
      }
      try {
        this.socket.close();
      } catch {
        /* ignore */
      }
      this.socket = null;
    }
  }
}

/**
 * Attach `/api/bridge-pose` WebSocket upgrade to the Vite HTTP server.
 */
export function attachPoseRelay(httpServer) {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req, socket, head) => {
    const path = (req.url || "").split("?")[0];
    if (path !== "/api/bridge-pose") return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    let session = null;
    ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.type === "subscribe") {
        session?.stop();
        session = new PoseSession(ws, msg);
        session.start();
      } else if (msg.type === "unsubscribe") {
        session?.stop();
        session = null;
      }
    });
    ws.on("close", () => {
      session?.stop();
      session = null;
    });
    ws.on("error", () => {
      session?.stop();
      session = null;
    });
  });

  return wss;
}
