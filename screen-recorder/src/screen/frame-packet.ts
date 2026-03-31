export interface FramePatchMetadata {
  kind?: 'image' | 'copy';
  frameWidth: number;
  frameHeight: number;
  offsetX: number;
  offsetY: number;
  byteOffset: number;
  byteLength: number;
  sourceX?: number;
  sourceY?: number;
}

export interface FramePacketMetadata {
  format: 'image/webp';
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  frameWidth: number;
  frameHeight: number;
  offsetX: number;
  offsetY: number;
  isPartial: boolean;
  patches?: FramePatchMetadata[];
  timestamp: number;
  bytes: number;
  quality: number;
  diffRatio: number;
  skippedFrames: number;
}

export function encodeFramePacket(metadata: FramePacketMetadata, payload: Buffer): Buffer {
  const header = Buffer.from(JSON.stringify(metadata), 'utf8');
  const packet = Buffer.allocUnsafe(4 + header.byteLength + payload.byteLength);
  packet.writeUInt32BE(header.byteLength, 0);
  header.copy(packet, 4);
  payload.copy(packet, 4 + header.byteLength);
  return packet;
}
