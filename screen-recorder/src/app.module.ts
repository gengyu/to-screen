import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScreenModule } from './screen/screen.module';
import { SshModule } from './ssh/ssh.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    ScreenModule,
    SshModule,
  ],
})
export class AppModule {}
