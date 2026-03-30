import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors();
  app.useWebSocketAdapter(new WsAdapter(app));
  
  const port = process.env.PORT || 3000;
  await app.listen(port);
  console.log(`Web controller server running on http://localhost:${port}`);
}
bootstrap();
