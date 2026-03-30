import { Module } from '@nestjs/common';
import { RemoteGateway } from './remote.gateway';
import { RemoteService } from './remote.service';
import { SshTunnelModule } from '../ssh-tunnel/ssh-tunnel.module';

@Module({
  imports: [SshTunnelModule],
  providers: [RemoteGateway, RemoteService],
  exports: [RemoteService],
})
export class RemoteModule {}
