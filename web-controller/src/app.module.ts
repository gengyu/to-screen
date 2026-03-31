import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join } from 'path';
import { PerfLogService } from './perf-log.service';
import { RemoteModule } from './remote/remote.module';
import { SshTunnelModule } from './ssh-tunnel/ssh-tunnel.module';
import { ConnectionController } from './connection.controller';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    ServeStaticModule.forRoot({
      rootPath: join(__dirname, '..', 'public'),
    }),
    SshTunnelModule,
    RemoteModule,
  ],
  providers: [PerfLogService],
  controllers: [ConnectionController],
})
export class AppModule {}
