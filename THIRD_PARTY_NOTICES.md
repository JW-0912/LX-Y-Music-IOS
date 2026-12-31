# Third Party Notices

## CyShineMusic (栖弦) 1.1.5 — 取链/播放/定时语义参考

- 项目：liruirui1218/CyShineMusic-iOS，tag `ios-v1.1.5`
- 许可证：MIT
- 用途：本分支 `prototype-ae-cyshine-amll` 的取链顺序（音质外层、脚本内层串行）、
  每源 6 秒超时、逐档降到 128k、播放失败排除续跑、睡眠定时到期直接暂停等
  **语义**参考其实现后以 React Native/TypeScript 独立重写，未复制其 Dart 源码。
- 播放内核保留 AetherEngine，未采用其 iOS AVPlayer 后端。
