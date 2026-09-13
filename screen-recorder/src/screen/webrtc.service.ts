import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { performance } from 'perf_hooks';
// NOTE (Bun): type-only import. The native `@roamhq/wrtc` binding is loaded
// lazily in `ensureMediaEngine()` so that `frames` mode (and process boot)
// never touches it. wrtc calls `uv_async_init`, which Bun does not support
// yet (oven-sh/bun#18546) and aborts the process on use.
import type { MediaStream, RTCIceCandidate, RTCPeerConnection, RTCRtpSender, RTCSessionDescription, nonstandard } from '@roamhq/wrtc';
import { PerfLogService } from '../perf-log.service';
import { RawFrameData, ScreenService } from './screen.service';

interface WebRtcOfferSignal {
  type: 'offer';
  sdp: string;
}

interface WebRtcAnswerSignal {
  type: 'answer';
  sdp: string;
}

interface WebRtcIceCandidateSignal {
  type: 'ice_candidate';
  candidate: RTCIceCandidateInit;
}

interface WebRtcCloseSignal {
  type: 'close';
}

type WebRtcSignal = WebRtcOfferSignal | WebRtcAnswerSignal | WebRtcIceCandidateSignal | WebRtcCloseSignal;

interface OutboundSignal {
  sessionId: string;
  signal: WebRtcSignal;
}

interface PeerSession {
  peerConnection: RTCPeerConnection;
  disconnectTimer: NodeJS.Timeout | null;
}

interface ParsedIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

@Injectable()
export class WebRtcService implements OnModuleDestroy {
  private readonly logger = new Logger(WebRtcService.name);
  private readonly sessions = new Map<string, PeerSession>();
  private readonly signalCallbacks: Array<(payload: OutboundSignal) => void> = [];
  // Lazily initialized native media engine (see note on the type-only import).
  private wrtcModule: typeof import('@roamhq/wrtc') | null = null;
  private videoSource: InstanceType<typeof nonstandard.RTCVideoSource> | null = null;
  private videoTrack: ReturnType<InstanceType<typeof nonstandard.RTCVideoSource>['createTrack']> | null = null;
  private readonly iceServers: ParsedIceServer[];
  private readonly maxBitrate: number;
  private readonly maxFramerate: number;
  private readonly minFrameIntervalMs: number;
  private rawFrameUnsubscribe: (() => void) | null = null;
  private pendingFrame: RawFrameData | null = null;
  private frameFlushTimer: NodeJS.Timeout | null = null;
  private isProcessingFrame = false;
  private lastFrameDeliveredAt = 0;
  private reusableI420Frame:
    | {
        width: number;
        height: number;
        data: Uint8Array;
      }
    | null = null;
  private metricsWindowStartedAt = Date.now();
  private webrtcMetrics = {
    deliveredFrames: 0,
    overwrittenFrames: 0,
    conversionMsTotal: 0,
    sourceAgeMsTotal: 0,
    maxSourceAgeMs: 0,
  };

  constructor(
    private readonly screenService: ScreenService,
    private readonly configService: ConfigService,
    private readonly perfLogService: PerfLogService,
  ) {
    this.iceServers = this.parseIceServers(this.configService.get<string>('WEBRTC_ICE_SERVERS'));
    this.maxBitrate = Number(this.configService.get<string>('WEBRTC_MAX_BITRATE', '4000000')) || 4000000;
    this.maxFramerate = Number(this.configService.get<string>('WEBRTC_MAX_FRAMERATE', '15')) || 15;
    this.minFrameIntervalMs = Math.max(1, Math.round(1000 / Math.max(1, this.maxFramerate)));
    if (this.isBunRuntime()) {
      this.logger.warn(
        'Running on Bun: the native WebRTC media engine (@roamhq/wrtc) is incompatible with Bun ' +
        '(unsupported uv_async_init, see oven-sh/bun#18546). `frames` transport works normally; ' +
        'WebRTC offers will be rejected with a clear error instead of crashing the process. ' +
        'Run screen-recorder on Node.js if you need WebRTC media.',
      );
    }
  }

  onSignal(callback: (payload: OutboundSignal) => void): () => void {
    this.signalCallbacks.push(callback);
    return () => {
      const index = this.signalCallbacks.indexOf(callback);
      if (index >= 0) {
        this.signalCallbacks.splice(index, 1);
      }
    };
  }

  getTransportState() {
    return {
      iceServers: this.iceServers,
      maxBitrate: this.maxBitrate,
      maxFramerate: this.maxFramerate,
      peerCount: this.sessions.size,
      ready: this.videoTrack !== null,
    };
  }

  isMediaEngineReady(): boolean {
    return this.videoTrack !== null;
  }

  private isBunRuntime(): boolean {
    return (
      typeof process !== 'undefined' &&
      !!(process as unknown as { versions?: { bun?: string } }).versions?.bun
    );
  }

  /**
   * Load the native wrtc binding and create the shared video source/track.
   * Must be called before any peer connection work. Refuses to run on Bun
   * (throwing a catchable error) because constructing the engine aborts the
   * Bun process (unsupported `uv_async_init`).
   */
  private async ensureMediaEngine(): Promise<void> {
    if (this.wrtcModule && this.videoSource && this.videoTrack) {
      return;
    }
    if (this.isBunRuntime()) {
      throw new Error(
        'WebRTC media engine (@roamhq/wrtc) is not compatible with the Bun runtime ' +
        '(unsupported uv_async_init, see oven-sh/bun#18546). ' +
        'Use STREAM_TRANSPORT=frames on Bun, or run screen-recorder on Node.js for WebRTC.',
      );
    }
    const wrtc: typeof import('@roamhq/wrtc') = await import('@roamhq/wrtc');
    const videoSource = new wrtc.nonstandard.RTCVideoSource({ isScreencast: true });
    const videoTrack = videoSource.createTrack();
    try {
      (videoTrack as unknown as { contentHint?: string }).contentHint = 'text';
    } catch {
      // Ignore when contentHint is unavailable in the wrtc binding.
    }
    this.wrtcModule = wrtc;
    this.videoSource = videoSource;
    this.videoTrack = videoTrack;
  }

  async handleSignal(sessionId: string, signal: WebRtcSignal): Promise<void> {
    switch (signal.type) {
      case 'offer':
        await this.handleOffer(sessionId, signal);
        break;
      case 'ice_candidate':
        await this.handleIceCandidate(sessionId, signal.candidate);
        break;
      case 'close':
        this.closeSession(sessionId);
        break;
      case 'answer':
        this.logger.warn(`Unexpected answer signal received for session ${sessionId}`);
        break;
      default:
        this.logger.warn(`Unknown WebRTC signal for session ${sessionId}`);
    }
  }

  closeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    this.sessions.delete(sessionId);
    this.clearDisconnectTimer(session);
    try {
      session.peerConnection.close();
    } catch (error) {
      this.logger.warn(`Failed to close WebRTC session ${sessionId}`, error as Error);
    }
    this.perfLogService.log('webrtc_session_closed', {
      sessionId,
      remainingPeers: this.sessions.size,
    });

    if (this.sessions.size === 0) {
      this.stopRawFrameSubscription();
    }
  }

  closeAllSessions(): void {
    for (const sessionId of [...this.sessions.keys()]) {
      this.closeSession(sessionId);
    }
  }

  onModuleDestroy(): void {
    this.clearFrameFlushTimer();
    this.stopRawFrameSubscription();
    this.closeAllSessions();
    this.videoTrack?.stop();
  }

  private async handleOffer(sessionId: string, signal: WebRtcOfferSignal): Promise<void> {
    this.closeSession(sessionId);
    await this.ensureMediaEngine();
    const wrtc = this.wrtcModule!;
    const videoTrack = this.videoTrack!;
    this.ensureRawFrameSubscription();

    const peerConnection = new wrtc.RTCPeerConnection({
      iceServers: this.iceServers,
    });
    this.perfLogService.log('webrtc_offer_received', {
      sessionId,
      activePeers: this.sessions.size,
      maxBitrate: this.maxBitrate,
      maxFramerate: this.maxFramerate,
    });

    const mediaStream = new wrtc.MediaStream();
    mediaStream.addTrack(videoTrack);
    const sender = peerConnection.addTrack(videoTrack, mediaStream);
    await this.applySenderParameters(sender);

    peerConnection.onicecandidate = (event) => {
      if (!event.candidate) {
        return;
      }

      this.emitSignal({
        sessionId,
        signal: {
          type: 'ice_candidate',
          candidate: event.candidate.toJSON(),
        },
      });
    };

    peerConnection.onconnectionstatechange = () => {
      const state = peerConnection.connectionState;
      if (state === 'connected') {
        this.clearDisconnectTimer(this.sessions.get(sessionId));
        this.perfLogService.log('webrtc_session_state', { sessionId, state });
        return;
      }

      if (state === 'disconnected') {
        const session = this.sessions.get(sessionId);
        if (!session || session.disconnectTimer) {
          return;
        }

        session.disconnectTimer = setTimeout(() => {
          const activeSession = this.sessions.get(sessionId);
          if (!activeSession || activeSession.peerConnection.connectionState !== 'disconnected') {
            return;
          }
          this.logger.log(`WebRTC session ${sessionId} remained disconnected, closing`);
          this.perfLogService.log('webrtc_session_state', { sessionId, state: 'disconnected_timeout' });
          this.closeSession(sessionId);
        }, 5000);
        return;
      }

      if (state === 'failed' || state === 'closed') {
        this.logger.log(`WebRTC session ${sessionId} moved to ${state}`);
        this.perfLogService.log('webrtc_session_state', { sessionId, state });
        this.closeSession(sessionId);
      }
    };

    this.sessions.set(sessionId, { peerConnection, disconnectTimer: null });

    await peerConnection.setRemoteDescription(new wrtc.RTCSessionDescription({
      type: 'offer',
      sdp: signal.sdp,
    }));

    const answer = await peerConnection.createAnswer();
    await peerConnection.setLocalDescription(answer);

    const localDescription = peerConnection.localDescription;
    if (!localDescription?.sdp) {
      throw new Error(`Failed to create local description for session ${sessionId}`);
    }

    this.emitSignal({
      sessionId,
      signal: {
        type: 'answer',
        sdp: localDescription.sdp,
      },
    });
  }

  private async handleIceCandidate(sessionId: string, candidate: RTCIceCandidateInit): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      this.logger.warn(`Received ICE candidate for unknown WebRTC session ${sessionId}`);
      return;
    }

    const wrtc = this.wrtcModule;
    if (!wrtc) {
      this.logger.warn(`Received ICE candidate for session ${sessionId} before the media engine was initialized`);
      return;
    }

    if (!candidate?.candidate) {
      await session.peerConnection.addIceCandidate(null);
      return;
    }

    await session.peerConnection.addIceCandidate(new wrtc.RTCIceCandidate(candidate));
  }

  private pushFrame(frame: RawFrameData): void {
    if (this.sessions.size === 0) {
      return;
    }

    if (this.pendingFrame) {
      this.webrtcMetrics.overwrittenFrames += 1;
    }
    this.pendingFrame = frame;
    this.scheduleFrameFlush();
  }

  private emitSignal(payload: OutboundSignal): void {
    this.signalCallbacks.forEach((callback) => callback(payload));
  }

  private ensureRawFrameSubscription(): void {
    if (this.rawFrameUnsubscribe) {
      return;
    }

    this.rawFrameUnsubscribe = this.screenService.onRawFrame((frame) => this.pushFrame(frame));
  }

  private stopRawFrameSubscription(): void {
    if (!this.rawFrameUnsubscribe) {
      return;
    }

    this.rawFrameUnsubscribe();
    this.rawFrameUnsubscribe = null;
    this.pendingFrame = null;
    this.clearFrameFlushTimer();
  }

  private scheduleFrameFlush(): void {
    if (this.isProcessingFrame || this.frameFlushTimer) {
      return;
    }

    const elapsed = Date.now() - this.lastFrameDeliveredAt;
    const waitMs = Math.max(0, this.minFrameIntervalMs - elapsed);
    this.frameFlushTimer = setTimeout(() => {
      this.frameFlushTimer = null;
      void this.flushPendingFrame();
    }, waitMs);
  }

  private async flushPendingFrame(): Promise<void> {
    if (this.isProcessingFrame || !this.pendingFrame || this.sessions.size === 0) {
      return;
    }

    this.isProcessingFrame = true;
    const frame = this.pendingFrame;
    this.pendingFrame = null;

    try {
      const wrtc = this.wrtcModule;
      const videoSource = this.videoSource;
      if (!wrtc || !videoSource) {
        return;
      }
      const conversionStartedAt = performance.now();
      const evenFrame = this.ensureEvenFrame(frame);
      const rgbaFrame = {
        width: evenFrame.width,
        height: evenFrame.height,
        data: new Uint8Array(evenFrame.data),
      };
      const i420Frame = this.getReusableI420Frame(evenFrame.width, evenFrame.height);
      wrtc.nonstandard.rgbaToI420(rgbaFrame, i420Frame);
      videoSource.onFrame(i420Frame);
      const conversionDoneAt = performance.now();
      this.lastFrameDeliveredAt = Date.now();
      const sourceAgeMs = this.lastFrameDeliveredAt - frame.timestamp;
      this.webrtcMetrics.deliveredFrames += 1;
      this.webrtcMetrics.conversionMsTotal += conversionDoneAt - conversionStartedAt;
      this.webrtcMetrics.sourceAgeMsTotal += sourceAgeMs;
      this.webrtcMetrics.maxSourceAgeMs = Math.max(this.webrtcMetrics.maxSourceAgeMs, sourceAgeMs);
      this.flushMetricsIfNeeded();
    } catch (error) {
      this.logger.error('Failed to push WebRTC frame', error as Error);
      this.perfLogService.log('webrtc_frame_error', {
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.isProcessingFrame = false;
      if (this.pendingFrame) {
        this.scheduleFrameFlush();
      }
    }
  }

  private ensureEvenFrame(frame: RawFrameData): RawFrameData {
    const targetWidth = frame.width % 2 === 0 ? frame.width : frame.width - 1;
    const targetHeight = frame.height % 2 === 0 ? frame.height : frame.height - 1;

    if (targetWidth === frame.width && targetHeight === frame.height) {
      return frame;
    }

    const bytesPerPixel = frame.channels;
    const cropped = Buffer.allocUnsafe(targetWidth * targetHeight * bytesPerPixel);

    for (let y = 0; y < targetHeight; y += 1) {
      const sourceStart = y * frame.width * bytesPerPixel;
      const sourceEnd = sourceStart + targetWidth * bytesPerPixel;
      const targetStart = y * targetWidth * bytesPerPixel;
      frame.data.copy(cropped, targetStart, sourceStart, sourceEnd);
    }

    return {
      ...frame,
      data: cropped,
      width: targetWidth,
      height: targetHeight,
    };
  }

  private getReusableI420Frame(width: number, height: number): { width: number; height: number; data: Uint8Array } {
    if (
      this.reusableI420Frame &&
      this.reusableI420Frame.width === width &&
      this.reusableI420Frame.height === height
    ) {
      return this.reusableI420Frame;
    }

    this.reusableI420Frame = {
      width,
      height,
      data: new Uint8Array((width * height * 3) / 2),
    };
    return this.reusableI420Frame;
  }

  private clearFrameFlushTimer(): void {
    if (!this.frameFlushTimer) {
      return;
    }

    clearTimeout(this.frameFlushTimer);
    this.frameFlushTimer = null;
  }

  private clearDisconnectTimer(session?: PeerSession): void {
    if (!session?.disconnectTimer) {
      return;
    }

    clearTimeout(session.disconnectTimer);
    session.disconnectTimer = null;
  }

  private flushMetricsIfNeeded(): void {
    const now = Date.now();
    if (now - this.metricsWindowStartedAt < 2000) {
      return;
    }

    const deliveredFrames = Math.max(1, this.webrtcMetrics.deliveredFrames);
    this.perfLogService.log('webrtc_delivery_summary', {
      peers: this.sessions.size,
      deliveredFrames: this.webrtcMetrics.deliveredFrames,
      overwrittenFrames: this.webrtcMetrics.overwrittenFrames,
      avgConversionMs: Number((this.webrtcMetrics.conversionMsTotal / deliveredFrames).toFixed(2)),
      avgSourceAgeMs: Number((this.webrtcMetrics.sourceAgeMsTotal / deliveredFrames).toFixed(2)),
      maxSourceAgeMs: Number(this.webrtcMetrics.maxSourceAgeMs.toFixed(2)),
    });

    this.metricsWindowStartedAt = now;
    this.webrtcMetrics = {
      deliveredFrames: 0,
      overwrittenFrames: 0,
      conversionMsTotal: 0,
      sourceAgeMsTotal: 0,
      maxSourceAgeMs: 0,
    };
  }

  private async applySenderParameters(sender: RTCRtpSender): Promise<void> {
    try {
      if (typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
        return;
      }

      const parameters = sender.getParameters();
      const encodings = parameters.encodings?.length ? parameters.encodings : [{}];
      parameters.encodings = encodings.map((encoding) => ({
        ...encoding,
        maxBitrate: this.maxBitrate,
        maxFramerate: this.maxFramerate,
      }));
      await sender.setParameters(parameters);
    } catch (error) {
      this.logger.warn('Failed to apply WebRTC sender parameters', error as Error);
    }
  }

  private parseIceServers(rawValue?: string): ParsedIceServer[] {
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
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      } catch (error) {
        this.logger.warn('Failed to parse WEBRTC_ICE_SERVERS as JSON, falling back to comma-separated URLs.');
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
