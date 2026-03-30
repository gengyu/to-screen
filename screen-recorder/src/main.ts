import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors();
  app.useWebSocketAdapter(new WsAdapter(app));
  
  const port = process.env.PORT || 8080;
  await app.listen(port);
  console.log(`Screen recorder server running on port ${port}`);
}
bootstrap();
