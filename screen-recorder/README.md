# Screen Recorder (NestJS)

录制当前屏幕并通过鼠标键盘操控屏幕的 NestJS 服务器，支持通过 SSH 隧道传输数据。

## 功能

- 实时屏幕录制 (30 FPS)
- WebSocket 数据传输
- 鼠标控制（移动、点击、拖拽）
- 键盘控制（按键、组合键）
- SSH 隧道支持（可选）

## 安装

```bash
cd screen-recorder
npm install
```

## 配置

复制 `.env.example` 到 `.env` 并根据需要修改：

```bash
cp .env.example .env
```

### 环境变量

- `PORT` - WebSocket 服务器端口 (默认: 8080)
- `REMOTE_PORT` - 远程端口（用于 SSH 隧道）
- `SSH_HOST` - SSH 服务器地址（可选）
- `SSH_USERNAME` - SSH 用户名
- `SSH_PASSWORD` - SSH 密码
- `SSH_PRIVATE_KEY` - SSH 私钥路径（与密码二选一）
- `STREAM_TRANSPORT` - 传输模式，支持 `frames` 或 `webrtc`
- `WEBRTC_ICE_SERVERS` - WebRTC ICE 配置，支持 JSON 数组或逗号分隔的 STUN/TURN URL
- `WEBRTC_MAX_BITRATE` - WebRTC 视频发送最大码率，默认 `6000000`
- `WEBRTC_MAX_FRAMERATE` - WebRTC 视频发送最大帧率，默认 `15`

## 架构

- `ScreenGateway` - WebSocket 网关，处理客户端连接和控制指令
- `ScreenService` - 屏幕捕获服务
- `SshService` - SSH 隧道服务（可选）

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

## 依赖

- `screenshot-desktop` - 屏幕截图
- `robotjs` - 鼠标键盘控制
- `@nestjs/websockets` - WebSocket Gateway
- `node-ssh` - SSH 隧道
- `@nestjs/config` - 环境变量配置

## 注意事项

- macOS 需要授予屏幕录制和辅助功能权限
- Windows 可能需要以管理员权限运行
- Linux 需要安装 `libXtst` 等依赖
