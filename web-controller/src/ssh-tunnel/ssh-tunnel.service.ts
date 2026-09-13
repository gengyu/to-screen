import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NodeSSH } from 'node-ssh';
import { EventEmitter } from 'events';
import * as net from 'net';

export interface SshSessionConfig {
  host: string;
  port: number;
  username: string;
  password: string;
}

export interface PublicSshSessionState {
  configured: boolean;
  ready: boolean;
  host: string | null;
  port: number | null;
  username: string | null;
  remotePort: number;
  localPort: number;
}

@Injectable()
export class SshTunnelService implements OnModuleDestroy {
  private readonly logger = new Logger(SshTunnelService.name);
  private ssh: NodeSSH | null = null;
  private tunnelServer: net.Server | null = null;
  private localPort: number;
  private remotePort: number;
  private isReady = false;
  private isConnecting = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private sessionConfig: SshSessionConfig | null = null;
  private readonly eventEmitter = new EventEmitter();

  constructor(private configService: ConfigService) {
    this.localPort = this.configService.get<number>('TUNNEL_LOCAL_PORT', 18461);
    this.remotePort = this.configService.get<number>('TUNNEL_REMOTE_PORT', 8461);
  }

  async configureSession(config: SshSessionConfig): Promise<void> {
    const nextConfig: SshSessionConfig = {
      host: config.host.trim(),
      port: Number(config.port) || 22,
      username: config.username.trim(),
      password: config.password,
    };

    await this.disconnect();
    this.sessionConfig = nextConfig;

    try {
      await this.establishTunnel(false);
    } catch (error) {
      this.sessionConfig = null;
      await this.disconnect();
      throw error;
    }
  }

  async clearSession(): Promise<void> {
    this.sessionConfig = null;
    await this.disconnect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.disconnect();
  }

  private async establishTunnel(allowRetry = true): Promise<void> {
    if (!this.sessionConfig || this.isConnecting) {
      return;
    }

    this.isConnecting = true;
    this.clearReconnectTimer();

    try {
      this.ssh = new NodeSSH();
      await this.ssh.connect({
        host: this.sessionConfig.host,
        port: this.sessionConfig.port,
        username: this.sessionConfig.username,
        password: this.sessionConfig.password,
        tryKeyboard: true,
        onKeyboardInteractive: (_name, _instructions, _lang, prompts, finish) => {
          if (!prompts?.length) {
            finish([]);
            return;
          }

          finish(prompts.map(() => this.sessionConfig?.password || ''));
        },
      });

      await this.startLocalForwardServer();

      this.logger.log(`SSH tunnel established: localhost:${this.localPort} -> ${this.sessionConfig.host}:${this.remotePort}`);
      this.isReady = true;
      this.eventEmitter.emit('ready');

      this.ssh.connection?.on('close', () => {
        this.logger.warn('SSH connection closed');
        this.isReady = false;
        this.scheduleReconnect();
      });

      this.ssh.connection?.on('error', (error) => {
        this.logger.error('SSH connection error:', error);
      });
    } catch (error) {
      this.logger.error('SSH tunnel establishment failed:', error);
      this.isReady = false;
      await this.stopLocalForwardServer();
      if (allowRetry) {
        this.scheduleReconnect();
      }
      throw error;
    } finally {
      this.isConnecting = false;
    }
  }

  private async startLocalForwardServer(): Promise<void> {
    await this.stopLocalForwardServer();

    this.tunnelServer = net.createServer((socket) => {
      const connection = this.ssh?.connection;
      if (!connection) {
        socket.destroy();
        return;
      }

      connection.forwardOut(
        socket.remoteAddress || '127.0.0.1',
        socket.remotePort || 0,
        '127.0.0.1',
        this.remotePort,
        (error, stream) => {
          if (error || !stream) {
            this.logger.error('SSH forwardOut failed:', error);
            socket.destroy();
            return;
          }

          socket.pipe(stream);
          stream.pipe(socket);

          const destroyBoth = () => {
            socket.destroy();
            stream.destroy();
          };

          socket.on('error', destroyBoth);
          stream.on('error', destroyBoth);
        },
      );
    });

    await new Promise<void>((resolve, reject) => {
      if (!this.tunnelServer) {
        reject(new Error('Tunnel server not initialized'));
        return;
      }

      this.tunnelServer.once('error', reject);
      this.tunnelServer.listen(this.localPort, '127.0.0.1', () => {
        this.tunnelServer?.off('error', reject);
        resolve();
      });
    });
  }

  private scheduleReconnect(): void {
    if (!this.sessionConfig || this.reconnectTimer) {
      return;
    }

    this.reconnectTimer = setTimeout(async () => {
        this.reconnectTimer = null;
      try {
        await this.disconnect();
        await this.establishTunnel(true);
      } catch (error) {
        this.logger.warn('SSH reconnect attempt failed');
      }
    }, 5000);
  }

  async disconnect(): Promise<void> {
    this.isReady = false;
    this.clearReconnectTimer();
    await this.stopLocalForwardServer();

    if (this.ssh) {
      this.ssh.dispose();
      this.ssh = null;
    }
  }

  private async stopLocalForwardServer(): Promise<void> {
    if (!this.tunnelServer) {
      return;
    }

    const server = this.tunnelServer;
    this.tunnelServer = null;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  isTunnelReady(): boolean {
    return this.isReady;
  }

  hasSession(): boolean {
    return !!this.sessionConfig;
  }

  getLocalPort(): number {
    return this.localPort;
  }

  getState(): PublicSshSessionState {
    return {
      configured: !!this.sessionConfig,
      ready: this.isReady,
      host: this.sessionConfig?.host || null,
      port: this.sessionConfig?.port || null,
      username: this.sessionConfig?.username || null,
      remotePort: this.remotePort,
      localPort: this.localPort,
    };
  }

  onReady(callback: () => void): void {
    if (this.isReady) {
      callback();
      return;
    }
    this.eventEmitter.once('ready', callback);
  }
}
