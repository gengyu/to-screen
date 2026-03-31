import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server } from 'ws';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ScreenService, FrameData } from './screen.service';
import { mouse, keyboard, Button, Key, Point, screen } from '@nut-tree/nut-js';
import { encodeFramePacket } from './frame-packet';
import { WebRtcService } from './webrtc.service';

interface ControlMessage {
  type: 'mouse_move' | 'mouse_click' | 'mouse_down' | 'mouse_up' | 'key_press' | 'key_down' | 'key_up' | 'webrtc_signal' | 'refresh';
  data: any;
}

interface PointerPayload {
  normalizedX?: number;
  normalizedY?: number;
  sourceWidth?: number;
  sourceHeight?: number;
  button?: 'left' | 'middle' | 'right';
  double?: boolean;
}

interface ControlBounds {
  width: number;
  height: number;
}

@WebSocketGateway({
  path: '/',
  transports: ['websocket'],
})
export class ScreenGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(ScreenGateway.name);
  private clientSubscriptions = new Map<any, () => void>();
  private controlBoundsCache: ControlBounds | null = null;
  private controlBoundsFetchedAt = 0;
  private readonly CONTROL_BOUNDS_TTL_MS = 5000;
  private readonly MAX_CLIENT_BUFFERED_BYTES = 256 * 1024;
  private readonly transportMode: 'frames' | 'webrtc';
  private lastWakeAttemptAt = 0;

  constructor(
    private readonly screenService: ScreenService,
    private readonly webRtcService: WebRtcService,
    private readonly configService: ConfigService,
  ) {
    this.transportMode = this.configService.get<string>('STREAM_TRANSPORT', 'webrtc') === 'webrtc' ? 'webrtc' : 'frames';
    this.webRtcService.onSignal(({ sessionId, signal }) => {
      this.server.clients.forEach((client: any) => {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ type: 'webrtc_signal', sessionId, signal }));
        }
      });
    });
    this.screenService.onBlackFrame((stats) => {
      void this.wakeDisplay(stats);
    });
  }

  handleConnection(client: any) {
    this.logger.log(`Client connected: ${client.id || 'unknown'}`);
    
    // Start screen capture if not already running
    if (!this.screenService.getStatus()) {
      this.screenService.startCapture();
    }
    this.screenService.requestFullFrame();
    
    // Subscribe to frame updates
    const unsubscribe = this.screenService.onFrame((frame: FrameData) => {
          if (client.readyState !== 1) {
            return;
          }

          if (client.bufferedAmount > this.MAX_CLIENT_BUFFERED_BYTES) {
            return;
          }

          client.send(encodeFramePacket({
            format: frame.format,
            width: frame.width,
            height: frame.height,
            sourceWidth: frame.sourceWidth,
            sourceHeight: frame.sourceHeight,
            frameWidth: frame.frameWidth,
            frameHeight: frame.frameHeight,
            offsetX: frame.offsetX,
            offsetY: frame.offsetY,
            isPartial: frame.isPartial,
            patches: frame.patches,
            timestamp: frame.timestamp,
            bytes: frame.bytes,
            quality: frame.quality,
            diffRatio: frame.diffRatio,
            skippedFrames: frame.skippedFrames,
          }, frame.data), { binary: true });
        });
    this.clientSubscriptions.set(client, unsubscribe);

    if (client.readyState === 1) {
      client.send(JSON.stringify({
        type: 'transport',
        transport: {
          configured: this.transportMode,
          active: this.transportMode,
          webrtcReady: this.transportMode === 'webrtc',
          note: this.transportMode === 'webrtc' ? 'WebRTC transport active' : undefined,
          ...this.webRtcService.getTransportState(),
        },
      }));
    }

    client.on('message', async (raw: Buffer, isBinary: boolean) => {
      if (isBinary) {
        return;
      }

      try {
        const message = JSON.parse(raw.toString()) as ControlMessage;
        if (message.type === 'webrtc_signal') {
          const sessionId = typeof message.data?.sessionId === 'string' ? message.data.sessionId : '';
          if (!sessionId) {
            return;
          }
          await this.webRtcService.handleSignal(sessionId, message.data.signal);
          return;
        }
        await this.executeControl(message);
      } catch (error) {
        this.logger.error('Failed to handle control message:', error);
      }
    });
  }

  handleDisconnect(client: any) {
    this.logger.log(`Client disconnected: ${client.id || 'unknown'}`);
    const unsubscribe = this.clientSubscriptions.get(client);
    if (unsubscribe) {
      unsubscribe();
      this.clientSubscriptions.delete(client);
    }
    
    // Stop capture if no clients
    if (this.server.clients.size === 0) {
      this.webRtcService.closeAllSessions();
      this.screenService.stopCapture();
    }
  }

  private async executeControl(msg: ControlMessage): Promise<void> {
    try {
      switch (msg.type) {
        case 'mouse_move': {
          const point = await this.resolveControlPoint(msg.data);
          if (point) {
            await mouse.setPosition(point);
          }
          break;
        }
        case 'mouse_click':
          await this.moveMouseIfNeeded(msg.data);
          const { button, double } = msg.data;
          const btn = button === 'right' ? Button.RIGHT : button === 'middle' ? Button.MIDDLE : Button.LEFT;
          if (double) {
            await mouse.doubleClick(btn);
          } else {
            await mouse.click(btn);
          }
          break;
        case 'mouse_down':
          await this.moveMouseIfNeeded(msg.data);
          const downBtn = msg.data.button === 'right' ? Button.RIGHT : msg.data.button === 'middle' ? Button.MIDDLE : Button.LEFT;
          await mouse.pressButton(downBtn);
          break;
        case 'mouse_up':
          await this.moveMouseIfNeeded(msg.data);
          const upBtn = msg.data.button === 'right' ? Button.RIGHT : msg.data.button === 'middle' ? Button.MIDDLE : Button.LEFT;
          await mouse.releaseButton(upBtn);
          break;
        case 'key_press':
          await this.tapKey(msg.data.key);
          break;
        case 'key_down':
          await this.pressKey(msg.data.key);
          break;
        case 'key_up':
          await this.releaseKey(msg.data.key);
          break;
        case 'refresh':
          this.screenService.requestFullFrame();
          break;
        default:
          this.logger.warn('Unknown message type:', msg.type);
      }
    } catch (error) {
      this.logger.error('Control action failed:', error);
    }
  }

  private async wakeDisplay(stats: { avgLuma: number; variance: number; consecutiveFrames: number }): Promise<void> {
    if (this.server.clients.size === 0) {
      return;
    }

    const now = Date.now();
    if (now - this.lastWakeAttemptAt < 10000) {
      return;
    }
    this.lastWakeAttemptAt = now;

    this.logger.warn(
      `Detected mostly black frames, attempting display wake. avgLuma=${stats.avgLuma}, variance=${stats.variance}, consecutive=${stats.consecutiveFrames}`,
    );

    try {
      await keyboard.pressKey(Key.LeftShift);
      await keyboard.releaseKey(Key.LeftShift);
    } catch (error) {
      this.logger.error('Failed to send wake key event:', error);
      return;
    }

    setTimeout(() => {
      this.screenService.requestFullFrame();
    }, 800);
  }

  private async tapKey(input: string): Promise<void> {
    const mappedKey = this.mapKey(input);
    if (mappedKey) {
      await keyboard.type(mappedKey);
      return;
    }
    await keyboard.type(input);
  }

  private async pressKey(input: string): Promise<void> {
    const mappedKey = this.mapKey(input);
    if (mappedKey) {
      await keyboard.pressKey(mappedKey);
      return;
    }
    if (input.length === 1) {
      await keyboard.type(input);
    }
  }

  private async releaseKey(input: string): Promise<void> {
    const mappedKey = this.mapKey(input);
    if (mappedKey) {
      await keyboard.releaseKey(mappedKey);
    }
  }

  private async moveMouseIfNeeded(data: PointerPayload): Promise<void> {
    const point = await this.resolveControlPoint(data);
    if (point) {
      await mouse.setPosition(point);
    }
  }

  private async resolveControlPoint(data: PointerPayload): Promise<Point | null> {
    if (
      typeof data?.normalizedX !== 'number' ||
      typeof data?.normalizedY !== 'number' ||
      typeof data?.sourceWidth !== 'number' ||
      typeof data?.sourceHeight !== 'number'
    ) {
      return null;
    }

    const clampedX = Math.max(0, Math.min(1, data.normalizedX));
    const clampedY = Math.max(0, Math.min(1, data.normalizedY));
    const controlBounds = await this.getControlBounds(data);
    const targetX = Math.round(clampedX * Math.max(0, controlBounds.width - 1));
    const targetY = Math.round(clampedY * Math.max(0, controlBounds.height - 1));

    return new Point(targetX, targetY);
  }

  private async getControlBounds(data: PointerPayload): Promise<ControlBounds> {
    const now = Date.now();
    if (this.controlBoundsCache && now - this.controlBoundsFetchedAt < this.CONTROL_BOUNDS_TTL_MS) {
      return this.controlBoundsCache;
    }

    try {
      const [width, height] = await Promise.all([screen.width(), screen.height()]);
      if (width > 0 && height > 0) {
        this.controlBoundsCache = { width, height };
        this.controlBoundsFetchedAt = now;
        return this.controlBoundsCache;
      }
    } catch (error) {
      this.logger.warn('Failed to read actual screen bounds for mouse mapping, falling back to screenshot dimensions.', error);
    }

    const fallbackBounds = {
      width: Math.max(1, Math.round(data.sourceWidth)),
      height: Math.max(1, Math.round(data.sourceHeight)),
    };
    this.controlBoundsCache = fallbackBounds;
    this.controlBoundsFetchedAt = now;
    return fallbackBounds;
  }

  private mapKey(input: string): Key | null {
    const keyMap: Record<string, Key> = {
      Enter: Key.Enter,
      Backspace: Key.Backspace,
      Tab: Key.Tab,
      Escape: Key.Escape,
      Delete: Key.Delete,
      ArrowUp: Key.Up,
      ArrowDown: Key.Down,
      ArrowLeft: Key.Left,
      ArrowRight: Key.Right,
      Shift: Key.LeftShift,
      Control: Key.LeftControl,
      Alt: Key.LeftAlt,
      Meta: Key.LeftSuper,
      ' ': Key.Space,
    };

    return keyMap[input] || null;
  }
}
