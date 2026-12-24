# 开源范围与第三方声明

本次发布仅交付源码。根目录 MIT 许可证覆盖本项目有权授权的代码。使用外部服务、模型、声音、工作流或素材时，需分别核对使用、商用与再分发条件。

## 随源码保留的署名

- CommandCode 协议适配来自 commandcode-proxy，保留 [core NOTICE](packages/commandcode-core/NOTICE.md)、[core LICENSE](packages/commandcode-core/LICENSE)、[runtime NOTICE](packages/commandcode-runtime/NOTICE.md) 与 [runtime LICENSE](packages/commandcode-runtime/LICENSE)。
- [Edge 适配文件](apps/server/voice/edge-gec.ts) 保留 [node-edge-tts](https://github.com/SchneeHertz/node-edge-tts/blob/master/LICENSE) 的 MIT 许可和版权声明。此许可不授予在线语音服务访问权。

## 安装依赖与二次发布

- [依赖清单](docs/dependencies.md) 记录本次 Windows 安装解析出的包。发布网页构建产物、安装程序、容器或离线包前，请针对实际分发内容重新收集完整许可文本、版权与 NOTICE。按相应条款提供源码、修改说明和重新链接所需材料。
- [sharp](https://github.com/lovell/sharp/blob/main/LICENSE) 为 Apache-2.0。Windows 原生包另含 LGPL-3.0-or-later 组件。浏览器兼容性数据 [caniuse-lite](https://github.com/browserslist/caniuse-lite) 由 Ben Briggs 等贡献，按 CC BY 4.0 提供。本仓库未复制该数据集。

## 外部工具与用户自备内容

- [ComfyUI](https://github.com/Comfy-Org/ComfyUI/blob/master/LICENSE) 采用 GPLv3。酒馆通过本地服务接口接入，用户另行安装。自定义节点、工作流和模型的许可须逐项核实。未附第三方 H3 工作流。
- [FFmpeg](https://ffmpeg.org/legal.html) 许可随构建选项变化，可能适用 LGPL 或 GPL。请核对实际构建与编解码器，勿直接打包来源不明的二进制。
- [RVC WebUI](https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI/blob/main/LICENSE) 上游代码为 MIT。整合包、训练素材和权重各有条款。VoiceStudio、OmniVoice、RVC、CUDA、Tailscale 和本地绘图环境由用户单独提供，未附安装包或权重。
- 仅使用获得许可的肖像、录音、角色、参考图、模型、LoRA、提示词和预设。外部 Provider 和托管服务依其服务条款使用。启用后可能发送用户选择的内容及上下文。请勿提交密钥、本机配置、数据库或生成结果。
