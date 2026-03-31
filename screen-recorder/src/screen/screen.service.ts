import { Injectable, Logger } from '@nestjs/common';
import * as screenshot from 'screenshot-desktop';
import * as sharp from 'sharp';

export interface FrameData {
  data: Buffer;
  format: 'image/webp';
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  frameWidth: number;
  frameHeight: number;
  offsetX: number;
  offsetY: number;
  isPartial: boolean;
  timestamp: number;
  bytes: number;
  quality: number;
  diffRatio: number;
  skippedFrames: number;
}

export interface RawFrameData {
  data: Buffer;
  width: number;
  height: number;
  channels: number;
  sourceWidth: number;
  sourceHeight: number;
  timestamp: number;
}

@Injectable()
export class ScreenService {
  private readonly logger = new Logger(ScreenService.name);
  private isCapturing = false;
  private isProcessingFrame = false;
  private captureInterval: NodeJS.Timeout | null = null;
  private readonly FPS = 12;
  private callbacks: ((frame: FrameData) => void)[] = [];
  private rawCallbacks: ((frame: RawFrameData) => void)[] = [];

  private readonly MAX_WIDTH = 1920;
  private readonly MAX_HEIGHT = 1080;
  private readonly DIFF_SAMPLE_STRIDE = 24;
  private readonly DIFF_THRESHOLD = 0.012;
  private readonly MAX_SILENCE_MS = 2000;
  private readonly MIN_QUALITY = 52;
  private readonly MAX_QUALITY = 82;
  private readonly TARGET_FRAME_BYTES = 110 * 1024;
  private readonly WEBP_EFFORT = 4;
  private readonly PARTIAL_DIFF_THRESHOLD = 18;
  private readonly PARTIAL_SCAN_STRIDE = 4;
  private readonly PARTIAL_PADDING = 12;
  private previousSample: Uint8Array | null = null;
  private previousRawFrame: Buffer | null = null;
  private skippedFramesSinceLastSend = 0;
  private lastSentAt = 0;

  onFrame(callback: (frame: FrameData) => void): () => void {
    this.callbacks.push(callback);
    return () => {
      const index = this.callbacks.indexOf(callback);
      if (index > -1) {
        this.callbacks.splice(index, 1);
      }
    };
  }

  onRawFrame(callback: (frame: RawFrameData) => void): () => void {
    this.rawCallbacks.push(callback);
    return () => {
      const index = this.rawCallbacks.indexOf(callback);
      if (index > -1) {
        this.rawCallbacks.splice(index, 1);
      }
    };
  }

  async captureScreen(): Promise<void> {
    if (this.isProcessingFrame) {
      return;
    }

    this.isProcessingFrame = true;

    try {
      const imgBuffer = await screenshot({ format: 'png' });
      const sourceMetadata = await sharp(imgBuffer).metadata();
      const processedImage = sharp(imgBuffer).resize(this.MAX_WIDTH, this.MAX_HEIGHT, {
        fit: 'inside',
        withoutEnlargement: true,
      });

      const { data: rawPixels, info } = await processedImage
        .clone()
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const rawFrame = {
        data: Buffer.from(rawPixels),
        width: info.width,
        height: info.height,
        channels: info.channels,
        sourceWidth: sourceMetadata.width || info.width,
        sourceHeight: sourceMetadata.height || info.height,
        timestamp: Date.now(),
      };
      this.rawCallbacks.forEach((cb) => cb(rawFrame));

      if (this.callbacks.length === 0) {
        return;
      }

      const diffRatio = this.calculateDiffRatio(rawPixels, info.width, info.height, info.channels);
      const now = Date.now();
      const shouldForceFrame = now - this.lastSentAt >= this.MAX_SILENCE_MS;

      if (this.previousSample && diffRatio < this.DIFF_THRESHOLD && !shouldForceFrame) {
        this.skippedFramesSinceLastSend += 1;
        return;
      }

      const diffBounds = this.calculateDiffBounds(rawPixels, info.width, info.height, info.channels);
      const shouldSendPartial = !shouldForceFrame && this.shouldSendPartialFrame(diffBounds, info.width, info.height);
      const region = shouldSendPartial && diffBounds
        ? diffBounds
        : { left: 0, top: 0, width: info.width, height: info.height };
      const imageForSend = shouldSendPartial
        ? processedImage.clone().extract(region)
        : processedImage.clone();
      const { compressedBuffer, quality } = await this.compressFrame(imageForSend, diffRatio);

      this.previousSample = this.buildSample(rawPixels, info.width, info.height, info.channels);
      this.previousRawFrame = Buffer.from(rawPixels);

      const frame = {
        data: compressedBuffer,
        format: 'image/webp' as const,
        width: info.width,
        height: info.height,
        sourceWidth: sourceMetadata.width || info.width,
        sourceHeight: sourceMetadata.height || info.height,
        frameWidth: region.width,
        frameHeight: region.height,
        offsetX: region.left,
        offsetY: region.top,
        isPartial: shouldSendPartial,
        timestamp: now,
        bytes: compressedBuffer.byteLength,
        quality,
        diffRatio,
        skippedFrames: this.skippedFramesSinceLastSend,
      };
      this.skippedFramesSinceLastSend = 0;
      this.lastSentAt = now;

      this.callbacks.forEach((cb) => cb(frame));
    } catch (error) {
      this.logger.error('Screen capture failed:', error);
    } finally {
      this.isProcessingFrame = false;
    }
  }

  private buildSample(rawPixels: Buffer, width: number, height: number, channels: number): Uint8Array {
    const samples: number[] = [];
    const stepX = Math.max(1, Math.floor(width / this.DIFF_SAMPLE_STRIDE));
    const stepY = Math.max(1, Math.floor(height / this.DIFF_SAMPLE_STRIDE));

    for (let y = 0; y < height; y += stepY) {
      for (let x = 0; x < width; x += stepX) {
        const offset = (y * width + x) * channels;
        const r = rawPixels[offset];
        const g = rawPixels[offset + 1];
        const b = rawPixels[offset + 2];
        samples.push(Math.round(r * 0.299 + g * 0.587 + b * 0.114));
      }
    }

    return Uint8Array.from(samples);
  }

  private calculateDiffRatio(rawPixels: Buffer, width: number, height: number, channels: number): number {
    const sample = this.buildSample(rawPixels, width, height, channels);
    if (!this.previousSample || this.previousSample.length !== sample.length) {
      this.previousSample = sample;
      return 1;
    }

    let changed = 0;
    for (let i = 0; i < sample.length; i += 1) {
      if (Math.abs(sample[i] - this.previousSample[i]) > 12) {
        changed += 1;
      }
    }

    return changed / sample.length;
  }

  private calculateDiffBounds(
    rawPixels: Buffer,
    width: number,
    height: number,
    channels: number,
  ): { left: number; top: number; width: number; height: number } | null {
    if (!this.previousRawFrame || this.previousRawFrame.length !== rawPixels.length) {
      return { left: 0, top: 0, width, height };
    }

    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;

    for (let y = 0; y < height; y += this.PARTIAL_SCAN_STRIDE) {
      for (let x = 0; x < width; x += this.PARTIAL_SCAN_STRIDE) {
        const offset = (y * width + x) * channels;
        const diff =
          Math.abs(rawPixels[offset] - this.previousRawFrame[offset]) +
          Math.abs(rawPixels[offset + 1] - this.previousRawFrame[offset + 1]) +
          Math.abs(rawPixels[offset + 2] - this.previousRawFrame[offset + 2]);

        if (diff < this.PARTIAL_DIFF_THRESHOLD) {
          continue;
        }

        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x + this.PARTIAL_SCAN_STRIDE);
        maxY = Math.max(maxY, y + this.PARTIAL_SCAN_STRIDE);
      }
    }

    if (maxX < 0 || maxY < 0) {
      return null;
    }

    const left = Math.max(0, minX - this.PARTIAL_PADDING);
    const top = Math.max(0, minY - this.PARTIAL_PADDING);
    const right = Math.min(width, maxX + this.PARTIAL_PADDING);
    const bottom = Math.min(height, maxY + this.PARTIAL_PADDING);

    return {
      left,
      top,
      width: Math.max(1, right - left),
      height: Math.max(1, bottom - top),
    };
  }

  private shouldSendPartialFrame(
    diffBounds: { left: number; top: number; width: number; height: number } | null,
    width: number,
    height: number,
  ): boolean {
    if (!diffBounds) {
      return false;
    }

    const fullArea = width * height;
    const partialArea = diffBounds.width * diffBounds.height;
    return partialArea > 0 && partialArea / fullArea < 0.55;
  }

  private selectQuality(diffRatio: number): number {
    if (diffRatio < 0.03) {
      return this.MIN_QUALITY;
    }
    if (diffRatio < 0.12) {
      return 64;
    }
    if (diffRatio < 0.24) {
      return 72;
    }
    return this.MAX_QUALITY;
  }

  private async compressFrame(image: sharp.Sharp, diffRatio: number): Promise<{ compressedBuffer: Buffer; quality: number }> {
    let quality = this.selectQuality(diffRatio);
    let compressedBuffer = await this.encodeWebp(image, quality);

    while (compressedBuffer.byteLength > this.TARGET_FRAME_BYTES && quality > this.MIN_QUALITY) {
      quality = Math.max(this.MIN_QUALITY, quality - 6);
      compressedBuffer = await this.encodeWebp(image, quality);
    }

    return { compressedBuffer, quality };
  }

  private encodeWebp(image: sharp.Sharp, quality: number): Promise<Buffer> {
    return image
      .clone()
      .webp({
        quality,
        effort: this.WEBP_EFFORT,
        smartSubsample: true,
      })
      .toBuffer();
  }

  startCapture(): void {
    if (this.isCapturing) return;
    
    this.isCapturing = true;
    this.captureInterval = setInterval(
      () => this.captureScreen(),
      1000 / this.FPS
    );
    this.logger.log(`Screen capture started at ${this.FPS} FPS`);
  }

  stopCapture(): void {
    if (!this.isCapturing) return;
    
    this.isCapturing = false;
    if (this.captureInterval) {
      clearInterval(this.captureInterval);
      this.captureInterval = null;
    }
    this.skippedFramesSinceLastSend = 0;
    this.lastSentAt = 0;
    this.previousSample = null;
    this.previousRawFrame = null;
    this.logger.log('Screen capture stopped');
  }

  getStatus(): boolean {
    return this.isCapturing;
  }
}
