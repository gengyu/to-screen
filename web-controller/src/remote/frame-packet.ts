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

export interface DecodedFramePacket {
  metadata: FramePacketMetadata;
  payload: Buffer;
}

export function encodeFramePacket(metadata: FramePacketMetadata, payload: Buffer): Buffer {
  const header = Buffer.from(JSON.stringify(metadata), 'utf8');
  const packet = Buffer.allocUnsafe(4 + header.byteLength + payload.byteLength);
  packet.writeUInt32BE(header.byteLength, 0);
  header.copy(packet, 4);
  payload.copy(packet, 4 + header.byteLength);
  return packet;
}

export function decodeFramePacket(packet: Buffer): DecodedFramePacket {
  const headerLength = packet.readUInt32BE(0);
  const headerStart = 4;
  const headerEnd = headerStart + headerLength;
  const metadata = JSON.parse(packet.subarray(headerStart, headerEnd).toString('utf8')) as FramePacketMetadata;
  const payload = packet.subarray(headerEnd);
  return { metadata, payload };
}
