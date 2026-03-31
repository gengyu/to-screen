import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MediaStream, RTCIceCandidate, RTCPeerConnection, RTCRtpSender, RTCSessionDescription, nonstandard } from '@roamhq/wrtc';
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
  private readonly videoSource = new nonstandard.RTCVideoSource({ isScreencast: true });
  private readonly videoTrack = this.videoSource.createTrack();
  private readonly iceServers: ParsedIceServer[];
  private readonly maxBitrate: number;
  private readonly maxFramerate: number;
  private rawFrameUnsubscribe: (() => void) | null = null;

  constructor(
    private readonly screenService: ScreenService,
    private readonly configService: ConfigService,
  ) {
    this.iceServers = this.parseIceServers(this.configService.get<string>('WEBRTC_ICE_SERVERS'));
    this.maxBitrate = Number(this.configService.get<string>('WEBRTC_MAX_BITRATE', '6000000')) || 6000000;
    this.maxFramerate = Number(this.configService.get<string>('WEBRTC_MAX_FRAMERATE', '15')) || 15;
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
      ready: true,
    };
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
    try {
      session.peerConnection.close();
    } catch (error) {
      this.logger.warn(`Failed to close WebRTC session ${sessionId}`, error as Error);
    }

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
    this.stopRawFrameSubscription();
    this.closeAllSessions();
    this.videoTrack.stop();
  }

  private async handleOffer(sessionId: string, signal: WebRtcOfferSignal): Promise<void> {
    this.closeSession(sessionId);
    this.ensureRawFrameSubscription();

    const peerConnection = new RTCPeerConnection({
      iceServers: this.iceServers,
    });

    const mediaStream = new MediaStream();
    mediaStream.addTrack(this.videoTrack);
    const sender = peerConnection.addTrack(this.videoTrack, mediaStream);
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
      if (state === 'failed' || state === 'disconnected' || state === 'closed') {
        this.logger.log(`WebRTC session ${sessionId} moved to ${state}`);
        this.closeSession(sessionId);
      }
    };

    this.sessions.set(sessionId, { peerConnection });

    await peerConnection.setRemoteDescription(new RTCSessionDescription({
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

    if (!candidate?.candidate) {
      await session.peerConnection.addIceCandidate(null);
      return;
    }

    await session.peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
  }

  private pushFrame(frame: RawFrameData): void {
    if (this.sessions.size === 0) {
      return;
    }

    const rgbaFrame = {
      width: frame.width,
      height: frame.height,
      data: new Uint8Array(frame.data),
    };
    const i420Frame = {
      width: frame.width,
      height: frame.height,
      data: new Uint8Array((frame.width * frame.height * 3) / 2),
    };

    nonstandard.rgbaToI420(rgbaFrame, i420Frame);
    this.videoSource.onFrame(i420Frame);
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
