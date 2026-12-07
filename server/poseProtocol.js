/**
 * Hologram bridge UDP wire helpers (v1).
 * Matches Downloads/streaming/protocol.py and Living BridgeClient.
 */

export const MAGIC = Buffer.from("HLOG");
export const PROTOCOL_VERSION = 1;
export const MSG_POSE = 0x01;
export const MSG_HELLO = 0x02;
export const MSG_ACK = 0x03;
export const MSG_BYE = 0x04;

export const POSE_SIZE = 88;
export const ACK_SIZE = 12;

export const PoseFlags = {
  REGISTRATION_VALID: 0x0001,
  FACET_LIVE: 0x0002,
  TRACKING_VALID: 0x0004,
  STALE: 0x0008,
  TOOL_VISIBLE: 0x0010,
  NON_NAVIGATIONAL: 0x0020,
};

export function encodeHello(token) {
  const raw = Buffer.from(String(token || ""), "utf8");
  if (raw.length > 255) throw new Error("Pairing token too long.");
  const header = Buffer.alloc(8);
  MAGIC.copy(header, 0);
  header.writeUInt8(PROTOCOL_VERSION, 4);
  header.writeUInt8(MSG_HELLO, 5);
  header.writeUInt16LE(raw.length, 6);
  return Buffer.concat([header, raw]);
}

export function encodeBye() {
  const buf = Buffer.alloc(8);
  MAGIC.copy(buf, 0);
  buf.writeUInt8(PROTOCOL_VERSION, 4);
  buf.writeUInt8(MSG_BYE, 5);
  buf.writeUInt16LE(0, 6);
  return buf;
}

export function decodeAck(buf) {
  if (!buf || buf.length !== ACK_SIZE) return null;
  if (buf.subarray(0, 4).compare(MAGIC) !== 0) return null;
  if (buf.readUInt8(4) !== PROTOCOL_VERSION || buf.readUInt8(5) !== MSG_ACK) return null;
  return {
    status: buf.readUInt16LE(6),
    sceneVersion: buf.readUInt32LE(8),
  };
}

export function decodePose(buf) {
  if (!buf || buf.length !== POSE_SIZE) return null;
  if (buf.subarray(0, 4).compare(MAGIC) !== 0) return null;
  if (buf.readUInt8(4) !== PROTOCOL_VERSION || buf.readUInt8(5) !== MSG_POSE) return null;

  const flags = buf.readUInt16LE(6);
  const seq = buf.readUInt32LE(8);
  // skip t_mono / source_ts (16 bytes)
  const sceneVersion = buf.readUInt32LE(28);
  const toolIdHash = buf.readUInt32LE(32);
  const confidence = buf.readFloatLE(36);
  const tipMm = [buf.readFloatLE(40), buf.readFloatLE(44), buf.readFloatLE(48)];
  const rotation = [];
  for (let i = 0; i < 9; i++) rotation.push(buf.readFloatLE(52 + i * 4));

  return { flags, seq, sceneVersion, toolIdHash, confidence, tipMm, rotation };
}

/** Living PosePacket.unusableReason — null when the tool may be drawn. */
export function poseUnusableReason(pose) {
  if (!pose) return "No pose";
  const { flags, confidence, tipMm, rotation } = pose;
  if (!tipMm?.every((v) => Number.isFinite(v)) || !Number.isFinite(confidence)) return "Invalid pose data";
  if (!rotation?.every((v) => Number.isFinite(v))) return "Invalid pose data";
  if (flags & PoseFlags.STALE) return "Source data is stale";
  if (!(flags & PoseFlags.TRACKING_VALID)) return "Tracking lost";
  if (!(flags & PoseFlags.FACET_LIVE)) return "Reference facet not visible";
  if (!(flags & PoseFlags.REGISTRATION_VALID)) return "Registration not valid";
  if (!(flags & PoseFlags.TOOL_VISIBLE)) return "Tool not visible";
  if (confidence <= 0) return "No tracking confidence";
  return null;
}
