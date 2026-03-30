import { Module } from '@nestjs/common';
import { ScreenGateway } from './screen.gateway';
import { ScreenService } from './screen.service';

@Module({
  providers: [ScreenGateway, ScreenService],
  exports: [ScreenService],
})
export class ScreenModule {}
