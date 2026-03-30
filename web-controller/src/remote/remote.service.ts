import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WebSocket } from 'ws';
import { SshTunnelService } from '../ssh-tunnel/ssh-tunnel.service';
import { decodeFramePacket, FramePacketMetadata } from './frame-packet';

interface ControlMessage {
  type: 'mouse_move' | 'mouse_click' | 'mouse_down' | 'mouse_up' | 'key_press' | 'key_down' | 'key_up';
  data: any;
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
  private directUrl: string;
  private receivedFrameCount = 0;
  private lastFrameAt: number | null = null;
  private lastFrameMetadata: FramePacketMetadata | null = null;
  private lastFramePayload: Buffer | null = null;

  constructor(
    private configService: ConfigService,
    private sshTunnelService: SshTunnelService,
  ) {
    this.directUrl = this.configService.get<string>('REMOTE_WS_URL', 'ws://localhost:8080');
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

  private getTargetUrl(): string {
    if (this.sshTunnelService.hasSession()) {
      return `ws://localhost:${this.sshTunnelService.getLocalPort()}`;
    }
    return this.directUrl;
  }
}
