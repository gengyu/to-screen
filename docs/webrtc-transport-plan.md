# WebRTC Transport Plan

这个分支用于在不影响当前图片帧链路的前提下，逐步引入可配置的 WebRTC 传输模式。

## 目标

- 保留当前 `frames` 模式作为稳定回退
- 通过配置切换到 `webrtc` 模式
- 先完成配置骨架和状态暴露，再逐步接入真正的信令和媒体传输

## 配置约定

- `STREAM_TRANSPORT=frames`
  - 默认值
  - 使用当前 `WebSocket + image/webp` 图片帧链路
- `STREAM_TRANSPORT=webrtc`
  - 进入 WebRTC 分支逻辑
  - 当前分支此阶段只暴露配置和状态，不接管现有传输

## 当前阶段已完成

- 在 `web-controller` 中解析 `STREAM_TRANSPORT`
- 在 `/api/connection/state` 和 `/api/connection/diagnostics` 中返回：
  - `configured`: 配置想走的模式
  - `active`: 当前实际运行的模式
  - `webrtcReady`: WebRTC 是否已接好
- 当配置为 `webrtc` 但媒体链路尚未实现时，明确回退到 `frames`

## 下一阶段计划

1. 增加信令通道
   - 复用现有 `web-controller` HTTP/WebSocket 服务
   - 新增 SDP exchange 和 ICE candidate 转发接口

2. 被控端接入桌面捕获媒体源
   - 优先评估系统级采集能力
   - 保留现有截图链路作为 fallback

3. 浏览器端接入 `RTCPeerConnection`
   - 单独渲染 `<video>` 容器
   - 保留当前 canvas 渲染路径，按模式切换

4. 输入控制继续复用现有控制消息
   - 鼠标/键盘控制先不迁移协议
   - 先把“视频走 WebRTC，控制走 WebSocket”跑通

## 为什么先这么做

- 主线稳定性优先
- 状态接口先定下来，后续不需要一边改协议一边改前端状态展示
- 便于在这个分支上持续迭代，而不把未完成的 WebRTC 逻辑混到当前稳定模式里
