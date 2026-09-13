import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors();
  // NOTE (Bun): pass the underlying HTTP server explicitly. `new WsAdapter(app)`
  // relies on `app instanceof NestApplication`, which fails under Bun because
  // user code is loaded as ESM while @nestjs/* internals are CJS (dual module
  // records), so the adapter would mistake the app for a raw HTTP server.
  app.useWebSocketAdapter(new WsAdapter(app.getHttpServer()));
  // Graceful shutdown: Ctrl+C / kill 时走 onModuleDestroy，断掉 ssh 隧道、
  // WebSocket 会话和日志流，不留幽灵进程/端口。
  app.enableShutdownHooks();
  
  const port = process.env.PORT || 7461;
  await app.listen(port);
  console.log(`Web controller server running on http://localhost:${port}`);
}
bootstrap();
