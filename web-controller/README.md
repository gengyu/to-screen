# Web Controller (NestJS)

浏览器端的远程屏幕控制器，基于 NestJS，通过 WebSocket 连接到 screen-recorder，实时显示屏幕并发送鼠标键盘指令。

## 功能

- 实时显示远程屏幕
- 鼠标控制（移动、点击、拖拽、双击）
- 键盘控制（按键输入）
- WebSocket 自动重连
- FPS 和延迟显示

## 安装

```bash
cd web-controller
npm install
```

## 配置

复制 `.env.example` 到 `.env` 并根据需要修改：

```bash
cp .env.example .env
```

### 环境变量

- `PORT` - Web 服务器端口 (默认: 3000)
- `REMOTE_WS_URL` - 远程 screen-recorder 的 WebSocket 地址
- `STREAM_TRANSPORT` - 传输模式，支持 `frames` 或 `webrtc`，默认 `frames`
- `WEBRTC_ICE_SERVERS` - WebRTC ICE 配置，需与 screen-recorder 保持一致
- `WEBRTC_MAX_BITRATE` - WebRTC 视频发送最大码率展示配置，默认 `6000000`
- `WEBRTC_MAX_FRAMERATE` - WebRTC 视频发送最大帧率展示配置，默认 `15`

## 使用

### 开发模式

```bash
npm run start:dev
```

### 生产模式

```bash
npm run build
npm run start:prod
```

## 访问

浏览器访问 `http://localhost:3000`

## 使用说明

1. 点击"连接"按钮连接到远程屏幕
2. 在屏幕区域使用鼠标和键盘进行控制
3. 点击"断开"断开连接

## 架构

- `RemoteGateway` - WebSocket 网关，处理浏览器客户端连接
- `RemoteService` - 远程连接服务，管理与 screen-recorder 的 WebSocket 连接
- `ServeStaticModule` - 提供前端页面

## 依赖

- `@nestjs/serve-static` - 静态文件服务
- `@nestjs/websockets` - WebSocket Gateway
- `ws` - WebSocket 客户端
- `node-ssh` - SSH 支持
