import { Injectable, Logger } from '@nestjs/common';
import { performance } from 'perf_hooks';
import * as screenshot from 'screenshot-desktop';
import * as sharp from 'sharp';
import { PerfLogService } from '../perf-log.service';
import { FramePatchMetadata } from './frame-packet';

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
  patches?: FramePatchMetadata[];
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

export interface BlackFrameStats {
  avgLuma: number;
  variance: number;
  consecutiveFrames: number;
}

@Injectable()
export class ScreenService {
  private readonly logger = new Logger(ScreenService.name);
  private isCapturing = false;
  private isProcessingFrame = false;
  private captureTimeout: NodeJS.Timeout | null = null;
  private readonly FPS = 15;
  private readonly MIN_CAPTURE_INTERVAL_MS = 50;
  private readonly MAX_CAPTURE_INTERVAL_MS = 1000;
  private callbacks: ((frame: FrameData) => void)[] = [];
  private rawCallbacks: ((frame: RawFrameData) => void)[] = [];
  private blackFrameCallbacks: Array<(stats: BlackFrameStats) => void> = [];

  private readonly MAX_WIDTH = 1920;
  private readonly MAX_HEIGHT = 1080;
  private readonly DIFF_SAMPLE_STRIDE = 24;
  private readonly DIFF_THRESHOLD = 0.01;
  private readonly MAX_SILENCE_MS = 900;
  private readonly MIN_QUALITY = 52;
  private readonly MAX_QUALITY = 82;
  private readonly TARGET_FRAME_BYTES = 110 * 1024;
  private readonly WEBP_EFFORT = 4;
  private readonly PARTIAL_DIFF_THRESHOLD = 18;
  private readonly PARTIAL_SCAN_STRIDE = 4;
  private readonly PARTIAL_PADDING = 12;
  private readonly PARTIAL_TILE_SIZE = 96;
  private readonly MAX_PARTIAL_PATCHES = 4;
  private readonly MAX_PARTIAL_AREA_RATIO = 0.42;
  private readonly FULL_FRAME_AREA_RATIO = 0.72;
  private previousSample: Uint8Array | null = null;
  private previousRawFrame: Buffer | null = null;
  private skippedFramesSinceLastSend = 0;
  private lastSentAt = 0;
  private lastCaptureDurationMs = 0;
  private motionScore = 0;
  private forceFullFrame = false;
  private consecutiveBlackFrames = 0;
  private lastBlackFrameNotifiedAt = 0;
  private captureMetricsWindowStartedAt = Date.now();
  private captureMetrics = {
    captures: 0,
    rawOnlyCaptures: 0,
    compressedFrames: 0,
    fullFrames: 0,
    partialFrames: 0,
    skippedFrames: 0,
    screenshotMsTotal: 0,
    rawPipelineMsTotal: 0,
    encodeMsTotal: 0,
    totalMsTotal: 0,
    maxTotalMs: 0,
    motionScoreTotal: 0,
    partialPatchCountTotal: 0,
  };

  constructor(private readonly perfLogService: PerfLogService) {}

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

  onBlackFrame(callback: (stats: BlackFrameStats) => void): () => void {
    this.blackFrameCallbacks.push(callback);
    return () => {
      const index = this.blackFrameCallbacks.indexOf(callback);
      if (index > -1) {
        this.blackFrameCallbacks.splice(index, 1);
      }
    };
  }

  async captureScreen(): Promise<void> {
    if (this.isProcessingFrame) {
      return;
    }

    this.isProcessingFrame = true;
    const captureStartedAt = performance.now();

    try {
      const imgBuffer = await screenshot({ format: 'png' });
      const screenshotDoneAt = performance.now();
      const processedImage = sharp(imgBuffer).resize(this.MAX_WIDTH, this.MAX_HEIGHT, {
        fit: 'inside',
        withoutEnlargement: true,
      });

      const { data: rawPixels, info } = await processedImage
        .clone()
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const rawReadyAt = performance.now();
      const sourceTimestamp = Date.now();

      this.inspectBlackFrame(rawPixels, info.width, info.height, info.channels);

      const diffRatio = this.calculateDiffRatio(rawPixels, info.width, info.height, info.channels);
      const now = Date.now();
      const shouldForceFrame = this.forceFullFrame || now - this.lastSentAt >= this.MAX_SILENCE_MS;
      this.motionScore = this.motionScore * 0.72 + diffRatio * 0.28;

      if (this.previousSample && diffRatio < this.DIFF_THRESHOLD && !shouldForceFrame) {
        this.skippedFramesSinceLastSend += 1;
        this.recordCaptureMetrics({
          isRawOnly: false,
          isPartial: false,
          wasSkipped: true,
          screenshotMs: screenshotDoneAt - captureStartedAt,
          rawPipelineMs: rawReadyAt - screenshotDoneAt,
          encodeMs: 0,
          totalMs: performance.now() - captureStartedAt,
          partialPatchCount: 0,
          motionScore: this.motionScore,
        });
        return;
      }

      const rawFrame = {
        data: rawPixels,
        width: info.width,
        height: info.height,
        channels: info.channels,
        sourceWidth: info.width,
        sourceHeight: info.height,
        timestamp: sourceTimestamp,
      };
      this.rawCallbacks.forEach((cb) => cb(rawFrame));

      if (this.callbacks.length === 0) {
        this.previousSample = this.buildSample(rawPixels, info.width, info.height, info.channels);
        this.previousRawFrame = Buffer.from(rawPixels);
        this.skippedFramesSinceLastSend = 0;
        this.lastSentAt = now;
        this.forceFullFrame = false;
        this.recordCaptureMetrics({
          isRawOnly: true,
          isPartial: false,
          wasSkipped: false,
          screenshotMs: screenshotDoneAt - captureStartedAt,
          rawPipelineMs: rawReadyAt - screenshotDoneAt,
          encodeMs: 0,
          totalMs: rawReadyAt - captureStartedAt,
          partialPatchCount: 0,
          motionScore: this.motionScore,
        });
        return;
      }

      const diffRegions = this.calculateDiffRegions(rawPixels, info.width, info.height, info.channels);
      const coverageRatio = this.calculateRegionCoverageRatio(diffRegions, info.width, info.height);
      const shouldSendPartial = !shouldForceFrame && this.shouldSendPartialFrame(diffRegions, info.width, info.height);
      const encodeStartedAt = performance.now();
      const { payload, patches, quality } = await this.buildCompressedFrame({
        processedImage,
        rawPixels,
        width: info.width,
        height: info.height,
        diffRatio,
        shouldSendPartial,
        diffRegions,
        coverageRatio,
      });
      const encodeDoneAt = performance.now();

      this.previousSample = this.buildSample(rawPixels, info.width, info.height, info.channels);
      this.previousRawFrame = Buffer.from(rawPixels);
      const primaryPatch = patches[0];

      const frame = {
        data: payload,
        format: 'image/webp' as const,
        width: info.width,
        height: info.height,
        sourceWidth: info.width,
        sourceHeight: info.height,
        frameWidth: primaryPatch.frameWidth,
        frameHeight: primaryPatch.frameHeight,
        offsetX: primaryPatch.offsetX,
        offsetY: primaryPatch.offsetY,
        isPartial: shouldSendPartial,
        patches,
        timestamp: now,
        bytes: payload.byteLength,
        quality,
        diffRatio,
        skippedFrames: this.skippedFramesSinceLastSend,
      };
      this.skippedFramesSinceLastSend = 0;
      this.lastSentAt = now;
      this.forceFullFrame = false;

      this.callbacks.forEach((cb) => cb(frame));
      this.recordCaptureMetrics({
        isRawOnly: false,
        isPartial: shouldSendPartial,
        wasSkipped: false,
        screenshotMs: screenshotDoneAt - captureStartedAt,
        rawPipelineMs: rawReadyAt - screenshotDoneAt,
        encodeMs: encodeDoneAt - encodeStartedAt,
        totalMs: encodeDoneAt - captureStartedAt,
        partialPatchCount: patches.length,
        motionScore: this.motionScore,
      });
    } catch (error) {
      this.logger.error('Screen capture failed:', error);
      this.perfLogService.log('capture_error', {
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.lastCaptureDurationMs = performance.now() - captureStartedAt;
      this.isProcessingFrame = false;
      if (this.isCapturing) {
        this.scheduleNextCapture();
      }
    }
  }

  private recordCaptureMetrics(metrics: {
    isRawOnly: boolean;
    isPartial: boolean;
    wasSkipped: boolean;
    screenshotMs: number;
    rawPipelineMs: number;
    encodeMs: number;
    totalMs: number;
    partialPatchCount: number;
    motionScore: number;
  }): void {
    this.captureMetrics.captures += 1;
    if (metrics.isRawOnly) {
      this.captureMetrics.rawOnlyCaptures += 1;
    }
    if (metrics.wasSkipped) {
      this.captureMetrics.skippedFrames += 1;
    } else if (!metrics.isRawOnly) {
      this.captureMetrics.compressedFrames += 1;
      if (metrics.isPartial) {
        this.captureMetrics.partialFrames += 1;
      } else {
        this.captureMetrics.fullFrames += 1;
      }
    }
    this.captureMetrics.screenshotMsTotal += metrics.screenshotMs;
    this.captureMetrics.rawPipelineMsTotal += metrics.rawPipelineMs;
    this.captureMetrics.encodeMsTotal += metrics.encodeMs;
    this.captureMetrics.totalMsTotal += metrics.totalMs;
    this.captureMetrics.maxTotalMs = Math.max(this.captureMetrics.maxTotalMs, metrics.totalMs);
    this.captureMetrics.motionScoreTotal += metrics.motionScore;
    this.captureMetrics.partialPatchCountTotal += metrics.partialPatchCount;

    const now = Date.now();
    if (now - this.captureMetricsWindowStartedAt < 2000) {
      return;
    }

    const captures = Math.max(1, this.captureMetrics.captures);
    this.perfLogService.log('capture_summary', {
      captures: this.captureMetrics.captures,
      rawOnlyCaptures: this.captureMetrics.rawOnlyCaptures,
      compressedFrames: this.captureMetrics.compressedFrames,
      fullFrames: this.captureMetrics.fullFrames,
      partialFrames: this.captureMetrics.partialFrames,
      skippedFrames: this.captureMetrics.skippedFrames,
      rawConsumerCount: this.rawCallbacks.length,
      frameConsumerCount: this.callbacks.length,
      avgScreenshotMs: Number((this.captureMetrics.screenshotMsTotal / captures).toFixed(2)),
      avgRawPipelineMs: Number((this.captureMetrics.rawPipelineMsTotal / captures).toFixed(2)),
      avgEncodeMs: Number((this.captureMetrics.encodeMsTotal / captures).toFixed(2)),
      avgTotalMs: Number((this.captureMetrics.totalMsTotal / captures).toFixed(2)),
      maxTotalMs: Number(this.captureMetrics.maxTotalMs.toFixed(2)),
      avgMotionScore: Number((this.captureMetrics.motionScoreTotal / captures).toFixed(4)),
      avgPatchCount: Number((this.captureMetrics.partialPatchCountTotal / captures).toFixed(2)),
    });

    this.captureMetricsWindowStartedAt = now;
    this.captureMetrics = {
      captures: 0,
      rawOnlyCaptures: 0,
      compressedFrames: 0,
      fullFrames: 0,
      partialFrames: 0,
      skippedFrames: 0,
      screenshotMsTotal: 0,
      rawPipelineMsTotal: 0,
      encodeMsTotal: 0,
      totalMsTotal: 0,
      maxTotalMs: 0,
      motionScoreTotal: 0,
      partialPatchCountTotal: 0,
    };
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

  private calculateDiffRegions(
    rawPixels: Buffer,
    width: number,
    height: number,
    channels: number,
  ): Array<{ left: number; top: number; width: number; height: number }> {
    if (!this.previousRawFrame || this.previousRawFrame.length !== rawPixels.length) {
      return [{ left: 0, top: 0, width, height }];
    }

    const tileSize = this.PARTIAL_TILE_SIZE;
    const columns = Math.ceil(width / tileSize);
    const rows = Math.ceil(height / tileSize);
    const changedTiles = Array.from({ length: rows }, () => Array<boolean>(columns).fill(false));

    for (let row = 0; row < rows; row += 1) {
      const startY = row * tileSize;
      const endY = Math.min(height, startY + tileSize);
      for (let col = 0; col < columns; col += 1) {
        const startX = col * tileSize;
        const endX = Math.min(width, startX + tileSize);
        let changedSamples = 0;
        let sampled = 0;

        for (let y = startY; y < endY; y += this.PARTIAL_SCAN_STRIDE) {
          for (let x = startX; x < endX; x += this.PARTIAL_SCAN_STRIDE) {
            const offset = (y * width + x) * channels;
            const diff =
              Math.abs(rawPixels[offset] - this.previousRawFrame[offset]) +
              Math.abs(rawPixels[offset + 1] - this.previousRawFrame[offset + 1]) +
              Math.abs(rawPixels[offset + 2] - this.previousRawFrame[offset + 2]);
            sampled += 1;
            if (diff >= this.PARTIAL_DIFF_THRESHOLD) {
              changedSamples += 1;
            }
          }
        }

        if (changedSamples > 0 && changedSamples / Math.max(1, sampled) >= 0.025) {
          changedTiles[row][col] = true;
        }
      }
    }

    const visited = Array.from({ length: rows }, () => Array<boolean>(columns).fill(false));
    const regions: Array<{ left: number; top: number; width: number; height: number }> = [];

    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < columns; col += 1) {
        if (!changedTiles[row][col] || visited[row][col]) {
          continue;
        }

        let minCol = col;
        let maxCol = col;
        let minRow = row;
        let maxRow = row;
        const queue: Array<[number, number]> = [[row, col]];
        visited[row][col] = true;

        while (queue.length > 0) {
          const [currentRow, currentCol] = queue.shift()!;
          minCol = Math.min(minCol, currentCol);
          maxCol = Math.max(maxCol, currentCol);
          minRow = Math.min(minRow, currentRow);
          maxRow = Math.max(maxRow, currentRow);

          const neighbors: Array<[number, number]> = [
            [currentRow - 1, currentCol],
            [currentRow + 1, currentCol],
            [currentRow, currentCol - 1],
            [currentRow, currentCol + 1],
          ];

          for (const [neighborRow, neighborCol] of neighbors) {
            if (
              neighborRow < 0 ||
              neighborRow >= rows ||
              neighborCol < 0 ||
              neighborCol >= columns ||
              visited[neighborRow][neighborCol] ||
              !changedTiles[neighborRow][neighborCol]
            ) {
              continue;
            }

            visited[neighborRow][neighborCol] = true;
            queue.push([neighborRow, neighborCol]);
          }
        }

        const left = Math.max(0, minCol * tileSize - this.PARTIAL_PADDING);
        const top = Math.max(0, minRow * tileSize - this.PARTIAL_PADDING);
        const right = Math.min(width, (maxCol + 1) * tileSize + this.PARTIAL_PADDING);
        const bottom = Math.min(height, (maxRow + 1) * tileSize + this.PARTIAL_PADDING);
        regions.push({
          left,
          top,
          width: Math.max(1, right - left),
          height: Math.max(1, bottom - top),
        });
      }
    }

    return this.mergeRegions(regions);
  }

  private mergeRegions(
    regions: Array<{ left: number; top: number; width: number; height: number }>,
  ): Array<{ left: number; top: number; width: number; height: number }> {
    if (regions.length <= 1) {
      return regions;
    }

    const merged = [...regions].sort((a, b) => (a.top - b.top) || (a.left - b.left));
    let changed = true;

    while (changed) {
      changed = false;
      for (let i = 0; i < merged.length; i += 1) {
        for (let j = i + 1; j < merged.length; j += 1) {
          if (!this.shouldMergeRegions(merged[i], merged[j])) {
            continue;
          }
          merged[i] = this.combineRegions(merged[i], merged[j]);
          merged.splice(j, 1);
          changed = true;
          break;
        }
        if (changed) {
          break;
        }
      }
    }

    while (merged.length > this.MAX_PARTIAL_PATCHES) {
      let bestPair: [number, number] = [0, 1];
      let bestCost = Number.POSITIVE_INFINITY;
      for (let i = 0; i < merged.length; i += 1) {
        for (let j = i + 1; j < merged.length; j += 1) {
          const combined = this.combineRegions(merged[i], merged[j]);
          const cost = combined.width * combined.height;
          if (cost < bestCost) {
            bestCost = cost;
            bestPair = [i, j];
          }
        }
      }
      merged[bestPair[0]] = this.combineRegions(merged[bestPair[0]], merged[bestPair[1]]);
      merged.splice(bestPair[1], 1);
    }

    return merged;
  }

  private shouldMergeRegions(
    first: { left: number; top: number; width: number; height: number },
    second: { left: number; top: number; width: number; height: number },
  ): boolean {
    const gapX = Math.max(
      0,
      Math.max(first.left, second.left) - Math.min(first.left + first.width, second.left + second.width),
    );
    const gapY = Math.max(
      0,
      Math.max(first.top, second.top) - Math.min(first.top + first.height, second.top + second.height),
    );
    return gapX <= this.PARTIAL_TILE_SIZE / 2 && gapY <= this.PARTIAL_TILE_SIZE / 2;
  }

  private combineRegions(
    first: { left: number; top: number; width: number; height: number },
    second: { left: number; top: number; width: number; height: number },
  ): { left: number; top: number; width: number; height: number } {
    const left = Math.min(first.left, second.left);
    const top = Math.min(first.top, second.top);
    const right = Math.max(first.left + first.width, second.left + second.width);
    const bottom = Math.max(first.top + first.height, second.top + second.height);
    return {
      left,
      top,
      width: right - left,
      height: bottom - top,
    };
  }

  private calculateRegionCoverageRatio(
    regions: Array<{ left: number; top: number; width: number; height: number }>,
    width: number,
    height: number,
  ): number {
    if (regions.length === 0) {
      return 0;
    }
    const coveredArea = regions.reduce((sum, region) => sum + region.width * region.height, 0);
    return coveredArea / Math.max(1, width * height);
  }

  private shouldSendPartialFrame(
    diffRegions: Array<{ left: number; top: number; width: number; height: number }>,
    width: number,
    height: number,
  ): boolean {
    if (diffRegions.length === 0) {
      return false;
    }

    const fullArea = width * height;
    const partialArea = diffRegions.reduce((sum, region) => sum + region.width * region.height, 0);
    const coverageRatio = partialArea / Math.max(1, fullArea);
    return coverageRatio > 0 && coverageRatio < this.MAX_PARTIAL_AREA_RATIO;
  }

  private selectQuality(diffRatio: number, coverageRatio: number, isPartial: boolean): number {
    if (isPartial && coverageRatio < 0.08) {
      return this.MAX_QUALITY;
    }
    if (isPartial && coverageRatio < 0.2) {
      return 78;
    }
    if (this.motionScore < 0.03) {
      return 76;
    }
    if (diffRatio < 0.08) {
      return 72;
    }
    if (diffRatio < 0.22) {
      return 66;
    }
    return 60;
  }

  private async compressFrame(
    image: sharp.Sharp,
    diffRatio: number,
    coverageRatio: number,
    isPartial: boolean,
  ): Promise<{ compressedBuffer: Buffer; quality: number }> {
    let quality = this.selectQuality(diffRatio, coverageRatio, isPartial);
    const targetBytes = isPartial
      ? Math.max(36 * 1024, Math.round(this.TARGET_FRAME_BYTES * Math.max(0.2, coverageRatio * 1.6)))
      : this.TARGET_FRAME_BYTES;
    let compressedBuffer = await this.encodeWebp(image, quality);

    while (compressedBuffer.byteLength > targetBytes && quality > this.MIN_QUALITY) {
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

  private async buildCompressedFrame(input: {
    processedImage: sharp.Sharp;
    rawPixels: Buffer;
    width: number;
    height: number;
    diffRatio: number;
    shouldSendPartial: boolean;
    diffRegions: Array<{ left: number; top: number; width: number; height: number }>;
    coverageRatio: number;
  }): Promise<{ payload: Buffer; patches: FramePatchMetadata[]; quality: number }> {
    const {
      processedImage,
      rawPixels,
      width,
      height,
      diffRatio,
      shouldSendPartial,
      diffRegions,
      coverageRatio,
    } = input;

    if (!shouldSendPartial || diffRegions.length === 0 || coverageRatio >= this.FULL_FRAME_AREA_RATIO) {
      const { compressedBuffer, quality } = await this.compressFrame(processedImage.clone(), diffRatio, 1, false);
      return {
        payload: compressedBuffer,
        patches: [{
          kind: 'image',
          frameWidth: width,
          frameHeight: height,
          offsetX: 0,
          offsetY: 0,
          byteOffset: 0,
          byteLength: compressedBuffer.byteLength,
        }],
        quality,
      };
    }

    const encodedPatches: Buffer[] = [];
    const patchMetadata: FramePatchMetadata[] = [];
    let qualityTotal = 0;
    let byteOffset = 0;

    for (const region of diffRegions) {
      const patchCoverage = (region.width * region.height) / Math.max(1, width * height);
      const { compressedBuffer, quality } = await this.compressFrame(
        processedImage.clone().extract(region),
        diffRatio,
        patchCoverage,
        true,
      );

      encodedPatches.push(compressedBuffer);
      patchMetadata.push({
        kind: 'image',
        frameWidth: region.width,
        frameHeight: region.height,
        offsetX: region.left,
        offsetY: region.top,
        byteOffset,
        byteLength: compressedBuffer.byteLength,
      });
      byteOffset += compressedBuffer.byteLength;
      qualityTotal += quality;
    }

    return {
      payload: Buffer.concat(encodedPatches),
      patches: patchMetadata,
      quality: Math.round(qualityTotal / Math.max(1, encodedPatches.length)),
    };
  }

  startCapture(): void {
    if (this.isCapturing) return;
    
    this.isCapturing = true;
    this.scheduleNextCapture(true);
    this.logger.log(`Screen capture started at ${this.FPS} FPS`);
  }

  stopCapture(): void {
    if (!this.isCapturing) return;
    
    this.isCapturing = false;
    if (this.captureTimeout) {
      clearTimeout(this.captureTimeout);
      this.captureTimeout = null;
    }
    this.skippedFramesSinceLastSend = 0;
    this.lastSentAt = 0;
    this.previousSample = null;
    this.previousRawFrame = null;
    this.forceFullFrame = false;
    this.consecutiveBlackFrames = 0;
    this.logger.log('Screen capture stopped');
  }

  getStatus(): boolean {
    return this.isCapturing;
  }

  requestFullFrame(): void {
    this.forceFullFrame = true;
  }

  private inspectBlackFrame(rawPixels: Buffer, width: number, height: number, channels: number): void {
    const stepX = Math.max(1, Math.floor(width / 48));
    const stepY = Math.max(1, Math.floor(height / 48));
    let total = 0;
    let totalSquared = 0;
    let samples = 0;

    for (let y = 0; y < height; y += stepY) {
      for (let x = 0; x < width; x += stepX) {
        const offset = (y * width + x) * channels;
        const luma = rawPixels[offset] * 0.299 + rawPixels[offset + 1] * 0.587 + rawPixels[offset + 2] * 0.114;
        total += luma;
        totalSquared += luma * luma;
        samples += 1;
      }
    }

    const avgLuma = total / Math.max(1, samples);
    const variance = totalSquared / Math.max(1, samples) - avgLuma * avgLuma;
    const isMostlyBlack = avgLuma < 6 && variance < 16;
    if (!isMostlyBlack) {
      this.consecutiveBlackFrames = 0;
      return;
    }

    this.consecutiveBlackFrames += 1;
    const now = Date.now();
    if (this.consecutiveBlackFrames < 2 || now - this.lastBlackFrameNotifiedAt < 10000) {
      return;
    }

    this.lastBlackFrameNotifiedAt = now;
    const stats = {
      avgLuma: Number(avgLuma.toFixed(2)),
      variance: Number(variance.toFixed(2)),
      consecutiveFrames: this.consecutiveBlackFrames,
    };
    this.perfLogService.log('black_frame_detected', stats);
    this.blackFrameCallbacks.forEach((cb) => cb(stats));
  }

  private scheduleNextCapture(immediate = false): void {
    if (!this.isCapturing || this.captureTimeout) {
      return;
    }

    const targetIntervalMs = this.selectCaptureIntervalMs();
    const adaptiveIntervalMs = Math.max(targetIntervalMs, this.lastCaptureDurationMs * 0.25);
    const delayMs = immediate
      ? 0
      : Math.max(this.MIN_CAPTURE_INTERVAL_MS, Math.min(this.MAX_CAPTURE_INTERVAL_MS, Math.round(adaptiveIntervalMs)));

    this.captureTimeout = setTimeout(() => {
      this.captureTimeout = null;
      void this.captureScreen();
    }, delayMs);
  }

  private selectCaptureIntervalMs(): number {
    if (this.motionScore < 0.004) {
      return 180;
    }
    if (this.motionScore < 0.015) {
      return 120;
    }
    if (this.motionScore < 0.05) {
      return 80;
    }
    return 1000 / this.FPS;
  }
}
