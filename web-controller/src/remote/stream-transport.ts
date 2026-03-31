export type StreamTransport = 'frames' | 'webrtc';

export interface StreamTransportState {
  configured: StreamTransport;
  active: StreamTransport;
  webrtcReady: boolean;
  iceServers?: Array<{
    urls: string | string[];
    username?: string;
    credential?: string;
  }>;
  maxBitrate?: number;
  maxFramerate?: number;
  note?: string;
}

export function parseStreamTransport(value?: string): StreamTransport {
  return value?.trim().toLowerCase() === 'webrtc' ? 'webrtc' : 'frames';
}
