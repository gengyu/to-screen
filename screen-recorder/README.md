# Screen Recorder (NestJS on Bun)

录制当前屏幕并通过鼠标键盘操控屏幕的 NestJS 服务器，运行在 Bun 上，支持通过 SSH 隧道传输数据。

## 技术栈

- 运行时/包管理：`Bun`（workspaces，见仓库根 `package.json` / `bunfig.toml`）
- 无需 `nest build` / `ts-node`：`bun src/main.ts` 直接运行 TS，`bun build` 打包

## 功能

- 实时屏幕录制 (30 FPS)
- WebSocket 数据传输
- 鼠标控制（移动、点击、拖拽）
- 键盘控制（按键、组合键）
- SSH 隧道支持（可选）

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

### 端口约定（与 web-controller 统一）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8461` | 本服务 HTTP+WS 端口 |
| `LOCAL_PORT` | `8461` | 反向隧道本地端，**必须与 `PORT` 一致** |
| `REMOTE_PORT` | `9461` | 反向隧道远端端口（`ssh -R REMOTE:localhost:LOCAL`） |

`web-controller` 的 `TUNNEL_REMOTE_PORT` / `REMOTE_WS_URL` 必须指向这里的 `PORT`。

### 环境变量

- `PORT` - WebSocket 服务器端口 (默认: 8461)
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
bun run dev        # bun --watch src/main.ts，启动前自动杀掉占用 PORT 的旧进程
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

## 依赖

- `screenshot-desktop` - 屏幕截图
- `@nut-tree/nut-js` - 鼠标键盘控制
- `@roamhq/wrtc` - WebRTC 媒体引擎（原生模块，**与 Bun 不兼容**，见下）
- `@nestjs/websockets` - WebSocket Gateway
- `node-ssh` - SSH 隧道
- `@nestjs/config` - 环境变量配置

## Bun 兼容性说明

- `frames` 传输模式在 Bun 下完整可用。
- `@roamhq/wrtc` 内部调用 `uv_async_init`，Bun 暂不支持（`oven-sh/bun#18546`），构造即导致进程 panic。
  因此 `WebRtcService` 对 wrtc 采用懒加载：启动和 `frames` 链路永不触碰原生模块；在 Bun 下收到 WebRTC offer
  会直接返回可捕获的错误（不断线、不崩溃），而不是让进程崩溃。
- 需要 WebRTC 推流时，用 Node.js 运行本服务：`node` + 原来的 `nest` 构建产物，或等 Bun 上游支持后再切回。

## 注意事项

- macOS 需要授予屏幕录制和辅助功能权限
- Windows 可能需要以管理员权限运行
- Linux 需要安装 `libXtst` 等依赖
