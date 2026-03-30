import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { SshTunnelService } from './ssh-tunnel.service';

@Module({
  imports: [ConfigModule],
  providers: [SshTunnelService],
  exports: [SshTunnelService],
})
export class SshTunnelModule {}
