# to-screen

基于 NestJS + WebSocket 的远程屏幕查看与控制工具。项目拆成两个可独立部署的服务：

- **screen-recorder**：被控端。捕获屏幕画面（默认 30 FPS），注入鼠标/键盘事件，可选通过 SSH 隧道暴露服务。
- **web-controller**：控制端。浏览器中实时查看远程屏幕并发送鼠标/键盘指令，支持 WebSocket 自动重连与 FPS/延迟显示。

## 功能

- 实时屏幕画面传输（WebSocket + `image/webp` 帧）
- 鼠标移动、点击、拖拽、双击与键盘输入
- SSH 隧道模式，控制端可直接连接受 NAT/内网保护的被控端
- 可配置的 WebRTC 传输骨架（`STREAM_TRANSPORT=webrtc`，未完成时自动回退到 `frames`）
- 连接状态与诊断接口：`/api/connection/state`、`/api/connection/diagnostics`

## 架构

```text
Browser (web-controller)
   │  WebSocket: 控制消息 + 画面帧
   ▼
web-controller (NestJS, :3000)
   │  WebSocket / SSH tunnel
   ▼
screen-recorder (NestJS, :8080)
   │  screenshot-desktop + robotjs
   ▼
Remote desktop
```

详细设计见 [`docs/webrtc-transport-plan.md`](docs/webrtc-transport-plan.md)。

## 快速开始

### 1. 启动被控端

```bash
cd screen-recorder
npm install
cp .env.example .env
npm run start:dev
```

macOS 需要在「系统设置 → 隐私与安全性」中给终端授予**屏幕录制**和**辅助功能**权限。

### 2. 启动控制端

```bash
cd web-controller
npm install
cp .env.example .env
npm run start:dev
```

浏览器打开 <http://localhost:3000>，点击「连接」。

### 3. 通过 SSH 隧道连接（可选）

在 `web-controller/.env` 中设置：

```bash
USE_SSH_TUNNEL=true
SSH_HOST=your-server
SSH_USERNAME=your-user
SSH_PRIVATE_KEY=/path/to/private/key
TUNNEL_LOCAL_PORT=18080
TUNNEL_REMOTE_PORT=8080
```

## 环境变量

两个服务都支持 `STREAM_TRANSPORT`（`frames` / `webrtc`）、`WEBRTC_ICE_SERVERS`、`WEBRTC_MAX_BITRATE`、`WEBRTC_MAX_FRAMERATE`。完整说明见各子目录的 `.env.example` 与 README。

## 安全提示

这是远程控制类工具，请只在**你拥有或已获明确授权**的机器上使用。不要把被控端直接暴露在公网；优先使用 SSH 隧道、VPN 或带认证的反向代理，并为控制端增加访问控制。

## License

MIT © 2026 gengyu
