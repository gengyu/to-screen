import { Module } from '@nestjs/common';
import { PerfLogService } from '../perf-log.service';
import { ScreenGateway } from './screen.gateway';
import { ScreenService } from './screen.service';
import { WebRtcService } from './webrtc.service';

@Module({
  providers: [ScreenGateway, ScreenService, WebRtcService, PerfLogService],
  exports: [ScreenService, WebRtcService, PerfLogService],
})
export class ScreenModule {}
