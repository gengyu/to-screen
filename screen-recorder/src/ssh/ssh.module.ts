import { Module } from '@nestjs/common';
import { SshService } from './ssh.service';
import { ConfigModule } from '@nestjs/config';

@Module({
  imports: [ConfigModule],
  providers: [SshService],
  exports: [SshService],
})
export class SshModule {}
