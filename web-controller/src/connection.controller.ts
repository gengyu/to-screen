import { Body, Controller, Delete, Get, Post } from '@nestjs/common';
import { execFile } from 'child_process';
import { PerfLogService } from './perf-log.service';
import { RemoteService } from './remote/remote.service';
import { SshSessionConfig, SshTunnelService } from './ssh-tunnel/ssh-tunnel.service';

interface ConnectRequestBody {
  host: string;
  port?: number;
  username: string;
  password: string;
}

interface OpenSettingsRequestBody {
  permission: 'screen-recording' | 'accessibility';
}

@Controller('api/connection')
export class ConnectionController {
  constructor(
    private readonly sshTunnelService: SshTunnelService,
    private readonly remoteService: RemoteService,
    private readonly perfLogService: PerfLogService,
  ) {}

  @Get('state')
  getState() {
    return {
      mode: this.sshTunnelService.hasSession() ? 'ssh' : 'direct',
      transport: this.remoteService.getTransportState(),
      ssh: this.sshTunnelService.getState(),
      remoteStatus: this.remoteService.getCurrentStatus(),
      remote: this.remoteService.getDebugState(),
    };
  }

  @Get('diagnostics')
  getDiagnostics() {
    const mode = this.sshTunnelService.hasSession() ? 'ssh' : 'direct';
    const remoteStatus = this.remoteService.getCurrentStatus();
    const remote = this.remoteService.getDebugState();
    const possibleIssues: string[] = [];

    if (remoteStatus !== 'connected') {
      possibleIssues.push('控制器还没有稳定连接到录屏服务，当前画面可能停留在旧帧或黑屏。');
    }

    if (remote.receivedFrameCount === 0) {
      possibleIssues.push('录屏服务尚未向控制器发送任何帧，通常是录屏服务未启动、端口不通，或远端截图失败。');
    }

    if (remote.receivedFrameCount > 0 && remote.lastFrameAt && Date.now() - remote.lastFrameAt > 5000) {
      possibleIssues.push('最近 5 秒没有收到新帧，当前画面可能不是实时内容。');
    }

    if (mode === 'direct') {
      possibleIssues.push('如果当前机器是 macOS，只能看到桌面背景或看不到其他窗口，最常见原因是没有授予 Terminal 或 Node 进程“屏幕录制”权限。');
      possibleIssues.push('如果画面能看到，但鼠标移动、点击某些应用无效，最常见原因是没有授予当前终端或 Node 进程“辅助功能”权限。');
      possibleIssues.push('某些窗口位于其他 Space、处于最小化状态，或属于受保护内容时，系统截图可能不会把它们正常捕获。');
      possibleIssues.push('如果录屏服务运行在无图形会话的环境里，即使连接成功，也可能只能拿到桌面背景或空白画面。');
    } else {
      possibleIssues.push('如果被控端是 macOS，需要在被控端授予运行 screen-recorder 的终端或 Node 进程“屏幕录制”权限。');
      possibleIssues.push('如果被控端是 macOS，鼠标和键盘控制还需要在被控端授予运行 screen-recorder 的终端或 Node 进程“辅助功能”权限。');
      possibleIssues.push('如果被控端当前没有活跃桌面会话，远程截图通常只能拿到背景、锁屏或空白内容。');
    }

    return {
      ok: true,
      mode,
      transport: this.remoteService.getTransportState(),
      remoteStatus,
      remote,
      possibleIssues,
      permissionHints: {
        screenRecording: possibleIssues.some((issue) => issue.includes('屏幕录制')),
        accessibility: possibleIssues.some((issue) => issue.includes('辅助功能')),
      },
    };
  }

  @Post('permissions/open-settings')
  async openPermissionSettings(@Body() body: OpenSettingsRequestBody) {
    const target = body?.permission === 'accessibility' ? 'accessibility' : 'screen-recording';
    const targetUrl = this.getPermissionSettingsUrl(target);

    try {
      await this.openUrl(targetUrl);
      return { ok: true, permission: target, opened: true };
    } catch (error) {
      return {
        ok: false,
        permission: target,
        opened: false,
        message: '无法自动打开 macOS 设置页，请手动前往“系统设置 > 隐私与安全性”。',
      };
    }
  }

  @Post('permissions/request-accessibility')
  async requestAccessibilityPermission() {
    try {
      const granted = await this.requestMacAccessibilityPermission();
      return {
        ok: true,
        permission: 'accessibility',
        granted,
        prompted: true,
      };
    } catch (error) {
      return {
        ok: false,
        permission: 'accessibility',
        granted: false,
        prompted: false,
        message: '无法触发 macOS 辅助功能权限请求，请改为手动打开系统设置。',
      };
    }
  }

  @Post('client-metrics')
  logClientMetrics(@Body() body: Record<string, unknown>) {
    this.perfLogService.log('client_metric', body || {});
    return { ok: true };
  }

  @Post('ssh')
  async configureSsh(@Body() body: ConnectRequestBody) {
    const host = body.host?.trim();
    const username = body.username?.trim();
    const password = body.password || '';
    const port = Number(body.port) || 22;

    if (!host) {
      return {
        ok: false,
        message: '主机不能为空',
      };
    }

    const isDirectHost = this.isDirectHost(host);

    if (isDirectHost) {
      this.remoteService.setDirectHost(host);
      this.remoteService.disconnect();
      await this.sshTunnelService.clearSession();
      await this.remoteService.reconnect();
      const remoteStatus = await this.remoteService.waitForSettledStatus(3000);

      return {
        ok: true,
        mode: 'direct',
        transport: this.remoteService.getTransportState(),
        ssh: this.sshTunnelService.getState(),
        remoteStatus,
        remote: this.remoteService.getDebugState(),
        message: '检测到本机地址，已自动切换为直连模式',
      };
    }

    if (!username || !password) {
      return {
        ok: false,
        message: 'SSH 主机、用户名和密码不能为空',
      };
    }

    const sessionConfig: SshSessionConfig = {
      host,
      port,
      username,
      password,
    };

    try {
      await this.sshTunnelService.configureSession(sessionConfig);
      await this.remoteService.reconnect();
      const remoteStatus = await this.remoteService.waitForSettledStatus(3000);

      return {
        ok: true,
        mode: 'ssh',
        transport: this.remoteService.getTransportState(),
        ssh: this.sshTunnelService.getState(),
        remoteStatus,
        remote: this.remoteService.getDebugState(),
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        message: detail ? `SSH 连接失败: ${detail}` : 'SSH 连接失败，请检查主机、端口、用户名和密码',
      };
    }
  }

  @Delete('ssh')
  async clearSsh() {
    this.remoteService.disconnect();
    await this.sshTunnelService.clearSession();

    return {
      ok: true,
      mode: 'direct',
      transport: this.remoteService.getTransportState(),
      ssh: this.sshTunnelService.getState(),
      remoteStatus: this.remoteService.getCurrentStatus(),
      remote: this.remoteService.getDebugState(),
    };
  }

  private isDirectHost(host: string): boolean {
    const normalizedHost = host.trim().toLowerCase();
    return normalizedHost === 'localhost';
  }

  private getPermissionSettingsUrl(permission: 'screen-recording' | 'accessibility'): string {
    if (permission === 'accessibility') {
      return 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
    }
    return 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';
  }

  private openUrl(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile('open', [url], (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  private requestMacAccessibilityPermission(): Promise<boolean> {
    const script = [
      'import ApplicationServices',
      'let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary',
      'let trusted = AXIsProcessTrustedWithOptions(options)',
      'print(trusted ? "true" : "false")',
    ].join('\n');

    return new Promise((resolve, reject) => {
      execFile('swift', ['-e', script], (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(stdout.toString().trim() === 'true');
      });
    });
  }
}
