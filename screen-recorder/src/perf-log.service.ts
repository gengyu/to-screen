import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { createWriteStream, mkdirSync, WriteStream } from 'fs';
import { dirname, join } from 'path';

@Injectable()
export class PerfLogService implements OnModuleDestroy {
  private readonly filePath: string;
  private readonly stream: WriteStream;

  constructor() {
    this.filePath = process.env.PERF_LOG_FILE?.trim() || join(process.cwd(), 'logs', 'transport-perf.log');
    mkdirSync(dirname(this.filePath), { recursive: true });
    this.stream = createWriteStream(this.filePath, { flags: 'a' });
  }

  log(event: string, payload: Record<string, unknown> = {}): void {
    const record = JSON.stringify({
      ts: new Date().toISOString(),
      app: 'screen-recorder',
      event,
      ...payload,
    });
    this.stream.write(`${record}\n`);
  }

  getFilePath(): string {
    return this.filePath;
  }

  onModuleDestroy(): void {
    this.stream.end();
  }
}
