import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WebSocket } from 'ws';
import { SshTunnelService } from '../ssh-tunnel/ssh-tunnel.service';
import { decodeFramePacket, FramePacketMetadata } from './frame-packet';
import { parseStreamTransport, StreamTransportState } from './stream-transport';

interface ControlMessage {
  type: 'mouse_move' | 'mouse_click' | 'mouse_down' | 'mouse_up' | 'key_press' | 'key_down' | 'key_up' | 'webrtc_signal' | 'refresh';
  data: any;
}

interface WebRtcSignalEnvelope {
  sessionId: string;
  signal: {
    type: 'offer' | 'answer' | 'ice_candidate' | 'close';
    sdp?: string;
    candidate?: {
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
      usernameFragment?: string | null;
    };
  };
}

@Injectable()
export class RemoteService implements OnModuleInit {
  private readonly logger = new Logger(RemoteService.name);
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private isConnected = false;
  private isConnecting = false;
  private shouldReconnect = true;
  private currentStatus = 'disconnected';
  private frameCallbacks: ((frame: Buffer, metadata: FramePacketMetadata) => void)[] = [];
  private statusCallbacks: ((status: string) => void)[] = [];
  private signalCallbacks: ((payload: WebRtcSignalEnvelope) => void)[] = [];
  private directUrl: string;
  private directUrlOverride: string | null = null;
  private configuredTransport = parseStreamTransport(process.env.STREAM_TRANSPORT || 'webrtc');
  private remoteTransport: StreamTransportState = {
    configured: this.configuredTransport,
    active: this.configuredTransport,
    webrtcReady: this.configuredTransport === 'webrtc',
    iceServers: this.parseIceServers(process.env.WEBRTC_ICE_SERVERS),
    maxBitrate: Number(process.env.WEBRTC_MAX_BITRATE || '4000000') || 4000000,
    maxFramerate: Number(process.env.WEBRTC_MAX_FRAMERATE || '15') || 15,
  };
  private receivedFrameCount = 0;
  private lastFrameAt: number | null = null;
  private lastFrameMetadata: FramePacketMetadata | null = null;
  private lastFramePayload: Buffer | null = null;

  constructor(
    private configService: ConfigService,
    private sshTunnelService: SshTunnelService,
  ) {
    this.directUrl = this.configService.get<string>('REMOTE_WS_URL', 'ws://localhost:8461');
    this.configuredTransport = parseStreamTransport(this.configService.get<string>('STREAM_TRANSPORT', 'webrtc'));
    this.remoteTransport = {
      configured: this.configuredTransport,
      active: this.configuredTransport,
      webrtcReady: this.configuredTransport === 'webrtc',
      iceServers: this.parseIceServers(this.configService.get<string>('WEBRTC_ICE_SERVERS')),
      maxBitrate: Number(this.configService.get<string>('WEBRTC_MAX_BITRATE', '4000000')) || 4000000,
      maxFramerate: Number(this.configService.get<string>('WEBRTC_MAX_FRAMERATE', '15')) || 15,
    };
  }

  onModuleInit(): void {
    if (this.sshTunnelService.hasSession()) {
      this.sshTunnelService.onReady(() => this.connect());
    }
  }

  connect(): void {
    if (this.isConnected || this.isConnecting) {
      return;
    }

    if (this.sshTunnelService.hasSession() && !this.sshTunnelService.isTunnelReady()) {
      this.notifyStatus('connecting');
      this.sshTunnelService.onReady(() => this.connect());
      return;
    }

    try {
      this.isConnecting = true;
      this.notifyStatus('connecting');
      const targetUrl = this.getTargetUrl();
      this.ws = new WebSocket(targetUrl);

      this.ws.on('open', () => {
        this.logger.log(`Connected to remote screen server: ${targetUrl}`);
        this.isConnected = true;
        this.isConnecting = false;
        this.notifyStatus('connected');
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
      });

      this.ws.on('message', (data: Buffer, isBinary: boolean) => {
        try {
          if (isBinary) {
            const packet = decodeFramePacket(Buffer.from(data));
            this.receivedFrameCount += 1;
            this.lastFrameAt = Date.now();
            this.lastFrameMetadata = packet.metadata;
            this.lastFramePayload = Buffer.from(packet.payload);
            this.frameCallbacks.forEach((cb) => cb(packet.payload, packet.metadata));
            return;
          }

          const message = JSON.parse(data.toString());
          if (message.type === 'status') {
            this.notifyStatus(message.status);
            return;
          }
          if (message.type === 'transport') {
            this.remoteTransport = {
              ...this.remoteTransport,
              ...message.transport,
              configured: this.configuredTransport,
            };
            return;
          }
          if (message.type === 'webrtc_signal' && message.sessionId && message.signal) {
            this.signalCallbacks.forEach((cb) => cb({
              sessionId: message.sessionId,
              signal: message.signal,
            }));
          }
        } catch (error) {
          this.logger.error('Failed to parse message:', error);
        }
      });

      this.ws.on('close', () => {
        this.logger.log('Disconnected from remote screen server');
        this.isConnected = false;
        this.isConnecting = false;
        this.notifyStatus('disconnected');
        if (this.shouldReconnect) {
          this.scheduleReconnect();
        }
      });

      this.ws.on('error', (error) => {
        this.logger.error('WebSocket error:', error);
        this.isConnecting = false;
        this.notifyStatus('error');
      });
    } catch (error) {
      this.logger.error('Connection failed:', error);
      this.isConnecting = false;
      if (this.shouldReconnect) {
        this.scheduleReconnect();
      }
    }
  }

  async reconnect(): Promise<void> {
    this.disconnectInternal(false);
    this.shouldReconnect = true;
    this.connect();
  }

  setDirectHost(host: string): void {
    const normalizedHost = host.trim();
    if (!normalizedHost) {
      this.directUrlOverride = null;
      return;
    }

    try {
      const nextUrl = new URL(this.directUrl);
      nextUrl.hostname = normalizedHost;
      this.directUrlOverride = nextUrl.toString();
    } catch (error) {
      this.logger.warn(`Failed to derive direct WebSocket URL from "${this.directUrl}", falling back to default port mapping.`);
      this.directUrlOverride = `ws://${normalizedHost}:8461`;
    }
  }

  private scheduleReconnect(): void {
    if (!this.reconnectTimer) {
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.logger.log('Attempting to reconnect...');
        this.connect();
      }, 3000);
    }
  }

  disconnect(): void {
    this.disconnectInternal(false);
  }

  private disconnectInternal(keepReconnect: boolean): void {
    this.shouldReconnect = keepReconnect;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.isConnected = false;
    this.isConnecting = false;
    if (!keepReconnect) {
      this.notifyStatus('disconnected');
    }
  }

  sendControl(message: ControlMessage): void {
    if (this.ws && this.isConnected) {
      this.ws.send(JSON.stringify(message));
    } else {
      this.logger.warn('Cannot send control, not connected');
    }
  }

  sendWebRtcSignal(sessionId: string, signal: WebRtcSignalEnvelope['signal']): void {
    this.sendControl({
      type: 'webrtc_signal',
      data: {
        sessionId,
        signal,
      },
    });
  }

  onFrame(callback: (frame: Buffer, metadata: FramePacketMetadata) => void): () => void {
    this.frameCallbacks.push(callback);
    return () => {
      const index = this.frameCallbacks.indexOf(callback);
      if (index > -1) {
        this.frameCallbacks.splice(index, 1);
      }
    };
  }

  onStatus(callback: (status: string) => void): () => void {
    this.statusCallbacks.push(callback);
    return () => {
      const index = this.statusCallbacks.indexOf(callback);
      if (index > -1) {
        this.statusCallbacks.splice(index, 1);
      }
    };
  }

  onSignal(callback: (payload: WebRtcSignalEnvelope) => void): () => void {
    this.signalCallbacks.push(callback);
    return () => {
      const index = this.signalCallbacks.indexOf(callback);
      if (index > -1) {
        this.signalCallbacks.splice(index, 1);
      }
    };
  }

  private notifyStatus(status: string): void {
    this.currentStatus = status;
    this.statusCallbacks.forEach((cb) => cb(status));
  }

  getConnectionStatus(): boolean {
    return this.isConnected;
  }

  getCurrentStatus(): string {
    if (this.sshTunnelService.hasSession() && !this.sshTunnelService.isTunnelReady()) {
      return 'connecting';
    }
    if (this.isConnected) {
      return 'connected';
    }
    if (this.isConnecting) {
      return 'connecting';
    }
    return this.currentStatus;
  }

  getDebugState() {
    return {
      status: this.getCurrentStatus(),
      targetUrl: this.getTargetUrl(),
      transport: this.getTransportState(),
      receivedFrameCount: this.receivedFrameCount,
      lastFrameAt: this.lastFrameAt,
      lastFrameMetadata: this.lastFrameMetadata,
    };
  }

  getLatestFrame(): { metadata: FramePacketMetadata; payload: Buffer } | null {
    if (!this.lastFrameMetadata || !this.lastFramePayload) {
      return null;
    }

    return {
      metadata: this.lastFrameMetadata,
      payload: Buffer.from(this.lastFramePayload),
    };
  }

  async waitForSettledStatus(timeoutMs = 5000): Promise<string> {
    const currentStatus = this.getCurrentStatus();
    if (currentStatus !== 'connecting') {
      return currentStatus;
    }

    return new Promise((resolve) => {
      let unsubscribe = () => undefined;
      const timer = setTimeout(() => {
        unsubscribe();
        resolve(this.getCurrentStatus());
      }, timeoutMs);

      unsubscribe = this.onStatus((status) => {
        if (status === 'connecting') {
          return;
        }
        clearTimeout(timer);
        unsubscribe();
        resolve(status);
      });
    });
  }

  getTransportState(): StreamTransportState {
    return {
      ...this.remoteTransport,
      configured: this.configuredTransport,
      active: this.configuredTransport === 'webrtc'
        ? this.remoteTransport.active || 'webrtc'
        : 'frames',
      webrtcReady: this.configuredTransport === 'webrtc'
        ? this.remoteTransport.webrtcReady !== false
        : false,
    };
  }

  private getTargetUrl(): string {
    if (this.sshTunnelService.hasSession()) {
      return `ws://localhost:${this.sshTunnelService.getLocalPort()}`;
    }
    return this.directUrlOverride || this.directUrl;
  }

  private parseIceServers(rawValue?: string): StreamTransportState['iceServers'] {
    if (!rawValue) {
      return [{ urls: ['stun:stun.l.google.com:19302'] }];
    }

    const trimmed = rawValue.trim();
    if (!trimmed) {
      return [{ urls: ['stun:stun.l.google.com:19302'] }];
    }

    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed;
        }
      } catch (error) {
        this.logger.warn('Failed to parse WEBRTC_ICE_SERVERS as JSON in web-controller, falling back to comma-separated URLs.');
      }
    }

    return [{
      urls: trimmed
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    }];
  }
}
