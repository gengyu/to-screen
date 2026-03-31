import { Module } from '@nestjs/common';
import { ScreenGateway } from './screen.gateway';
import { ScreenService } from './screen.service';
import { WebRtcService } from './webrtc.service';

@Module({
  providers: [ScreenGateway, ScreenService, WebRtcService],
  exports: [ScreenService, WebRtcService],
})
export class ScreenModule {}
