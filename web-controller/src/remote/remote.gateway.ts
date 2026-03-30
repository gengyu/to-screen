import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server } from 'ws';
import { Logger } from '@nestjs/common';
import { RemoteService } from './remote.service';
import { encodeFramePacket } from './frame-packet';

interface ControlMessage {
  type: 'mouse_move' | 'mouse_click' | 'mouse_down' | 'mouse_up' | 'key_press' | 'key_down' | 'key_up';
  data: any;
}

@WebSocketGateway({
  path: '/',
  transports: ['websocket'],
})
export class RemoteGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(RemoteGateway.name);
  private clientSubscriptions: Map<string, { unsubscribeFrame: () => void; unsubscribeStatus: () => void }> = new Map();

  constructor(private readonly remoteService: RemoteService) {}

  handleConnection(client: any) {
    const clientId = client.id || 'unknown';
    this.logger.log(`Browser client connected: ${clientId}`);

    // Connect to remote screen server if not connected
    if (!this.remoteService.getConnectionStatus()) {
      this.remoteService.connect();
    }

    // Send current connection status immediately
    const currentStatus = this.remoteService.getCurrentStatus();
    if (client.readyState === 1) {
      client.send(JSON.stringify({ type: 'status', status: currentStatus }));
    }

    // Subscribe to frame updates and forward to browser client
    const unsubscribeFrame = this.remoteService.onFrame((frame, metadata) => {
      if (client.readyState === 1) {
        client.send(encodeFramePacket(metadata, frame), { binary: true });
      }
    });

    // Subscribe to status updates
    const unsubscribeStatus = this.remoteService.onStatus((status) => {
      if (client.readyState === 1) {
        client.send(JSON.stringify({ type: 'status', status }));
      }
    });

    this.clientSubscriptions.set(clientId, { unsubscribeFrame, unsubscribeStatus });

    client.on('message', (raw: Buffer, isBinary: boolean) => {
      if (isBinary) {
        return;
      }

      try {
        const message = JSON.parse(raw.toString()) as ControlMessage;
        this.remoteService.sendControl(message);
      } catch (error) {
        this.logger.error('Failed to parse browser control message:', error);
      }
    });
  }

  handleDisconnect(client: any) {
    const clientId = client.id || 'unknown';
    this.logger.log(`Browser client disconnected: ${clientId}`);

    const subscriptions = this.clientSubscriptions.get(clientId);
    if (subscriptions) {
      subscriptions.unsubscribeFrame();
      subscriptions.unsubscribeStatus();
      this.clientSubscriptions.delete(clientId);
    }
  }
}
