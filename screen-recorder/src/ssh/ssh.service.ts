import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChildProcessWithoutNullStreams, spawn } from 'child_process';

@Injectable()
export class SshService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SshService.name);
  private sshProcess: ChildProcessWithoutNullStreams | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(private configService: ConfigService) {}

  async onModuleInit(): Promise<void> {
    const host = this.configService.get<string>('SSH_HOST');
    if (!host || this.isDirectHost(host)) {
      this.logger.log('SSH reverse tunnel not configured, skipping');
      return;
    }

    this.startTunnel();
  }

  async onModuleDestroy(): Promise<void> {
    await this.disconnect();
  }

  private startTunnel(): void {
    const host = this.configService.get<string>('SSH_HOST');
    const localPort = this.configService.get<number>('LOCAL_PORT', 8080);
    const remotePort = this.configService.get<number>('REMOTE_PORT', 9090);

    if (!host || this.isDirectHost(host)) {
      return;
    }

    this.stopReconnectTimer();

    const args = [
      '-N',
      '-o',
      'ExitOnForwardFailure=yes',
      '-R',
      `${remotePort}:localhost:${localPort}`,
      host,
    ];

    this.logger.log(`Starting local SSH reverse tunnel via host "${host}"`);
    this.sshProcess = spawn('ssh', args, {
      stdio: 'pipe',
    });

    this.sshProcess.stdout.on('data', (chunk) => {
      this.logger.debug(chunk.toString().trim());
    });

    this.sshProcess.stderr.on('data', (chunk) => {
      this.logger.warn(chunk.toString().trim());
    });

    this.sshProcess.on('close', (code) => {
      this.logger.warn(`SSH reverse tunnel closed with code ${code ?? 'unknown'}`);
      this.sshProcess = null;
      this.scheduleReconnect();
    });

    this.sshProcess.on('error', (error) => {
      this.logger.error('Failed to start local SSH reverse tunnel:', error);
      this.sshProcess = null;
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) {
      return;
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.startTunnel();
    }, 5000);
  }

  private stopReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  isConnected(): boolean {
    return !!this.sshProcess && !this.sshProcess.killed;
  }

  async disconnect(): Promise<void> {
    this.stopReconnectTimer();
    if (this.sshProcess) {
      this.sshProcess.kill('SIGTERM');
      this.sshProcess = null;
      this.logger.log('SSH reverse tunnel stopped');
    }
  }

  private isDirectHost(host: string): boolean {
    const normalizedHost = host.trim().toLowerCase();
    return normalizedHost === 'localhost' || normalizedHost === '127.0.0.1' || normalizedHost === '::1';
  }
}
