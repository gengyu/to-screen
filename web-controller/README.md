# Web Controller (NestJS on Bun)

浏览器端的远程屏幕控制器，基于 NestJS（Bun 运行时），通过 WebSocket 连接到 screen-recorder，实时显示屏幕并发送鼠标键盘指令。

## 技术栈

- 运行时/包管理：`Bun`（workspaces，见仓库根 `package.json` / `bunfig.toml`）
- 无需 `nest build` / `ts-node`：`bun src/main.ts` 直接运行 TS，`bun build` 打包

## 功能

- 实时显示远程屏幕
- 鼠标控制（移动、点击、拖拽、双击）
- 键盘控制（按键输入）
- WebSocket 自动重连
- FPS 和延迟显示

## 安装

```bash
# 仓库根目录，一次装好两个服务
bun install
```

## 配置

复制 `.env.example` 到 `.env` 并根据需要修改：

```bash
cp .env.example .env
```

### 端口约定（与 screen-recorder 统一）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `7461` | 本服务 HTTP+WS 端口，浏览器访问 `http://localhost:7461` |
| `TUNNEL_LOCAL_PORT` | `18461` | SSH 正向隧道本地监听 |
| `TUNNEL_REMOTE_PORT` | `8461` | 被控端 recorder 端口，**必须与 screen-recorder 的 `PORT` 一致** |
| `REMOTE_WS_URL` | `ws://localhost:8461` | 直连被控端地址，`8461` 同上 |

`bun run dev` 启动前会自动杀掉占用 `PORT` 的旧进程，重启不再换端口。

### 环境变量

- `PORT` - Web 服务器端口 (默认: 7461)
- `REMOTE_WS_URL` - 远程 screen-recorder 的 WebSocket 地址
- `STREAM_TRANSPORT` - 传输模式，支持 `frames` 或 `webrtc`，默认 `frames`
- `WEBRTC_ICE_SERVERS` - WebRTC ICE 配置，需与 screen-recorder 保持一致
- `WEBRTC_MAX_BITRATE` - WebRTC 视频发送最大码率展示配置，默认 `6000000`
- `WEBRTC_MAX_FRAMERATE` - WebRTC 视频发送最大帧率展示配置，默认 `15`

## 使用

### 开发模式

```bash
bun run dev        # bun --watch src/main.ts
```

### 生产模式

```bash
bun run build      # bun build --packages external，产物 dist/main.js
bun run start:prod # bun dist/main.js
```

### 类型检查

```bash
bun run typecheck
```

## 访问

浏览器访问 `http://localhost:7461`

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
