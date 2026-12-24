# 给安装 Agent 的模型清单

先完成基础安装，再按用户选择添加模型。以下命令从源码根目录执行，下载使用系统 curl。不要向用户索取密钥明文，也不要把未配置的可选服务当成启动错误。

## 第一次安装（Release ZIP 无需 Git）

使用 Node.js 22.22.2 与 pnpm 10.33.0。解压到新目录，进入包含 package.json 的那一层。Windows PowerShell 若阻止执行 pnpm.ps1，可使用 pnpm.cmd。依次执行，每步失败时先解决该步。

```powershell
node tools/models.mjs list
pnpm public:verify
pnpm install --frozen-lockfile
pnpm build
pnpm smoke
```

清洁检查只用于首次解压、构建前。已有安装请另解压验证，勿删除原目录、用户数据或构建缓存。构建含类型和依赖边界检查。smoke 使用临时数据、独立端口，检查后关闭测试服务。正常使用双击“一键启动.bat”。首次无角色与历史是正常的。通过 Provider 面板配置自己的主模型、辅助模型、接口与密钥，导入有权使用的角色卡和预设。需要真实对话时由用户确认费用与发送内容。

## 语义记忆（推荐，约 24 MB）

```powershell
pnpm models pull memory
pnpm models test memory
```

固定 Xenova/bge-small-zh-v1.5 的 5 个文件，默认位于 models/Xenova/bge-small-zh-v1.5。JG_EMBED_MODEL_DIR 指定其上层模型根目录。test 禁止远程加载，并用酒馆实际推理代码检查 512 维结果。可选 PostgreSQL 需安装 pgvector、创建数据库并配置 JG_PG_DSN，向量列要求 512 维。BGE 验收不代表数据库已连通。

## 声音工坊（按需安装）

| 命令 | 用途与依赖 |
|---|---|
| pnpm models pull omnivoice | VoiceStudio 原生合成，含文本和音频 tokenizer，约 3.27 GB |
| pnpm models pull vad | Silero VAD 语音分段，约 2.3 MB |
| pnpm models pull whisper | Whisper small 多语言转写，约 484 MB |
| pnpm models check speaker | 仅检查已提供的 CAMPPlus ONNX，约 28 MB。不可把 .bin 改名使用 |

[精确目录与文件摘要](../tools/models.json)对应 tools/voice/config.example.json 默认路径。自定义声音路径请自行复制已校验文件并配置 config.local.json。脚本只检查默认声音路径。CAMPPlus 暂无已核实的同版本下载源，缺失时跳过声纹分析并报告待配置。不要用近似版本顶替。

VoiceStudio 需另装兼容后端、Python 3.11、对应的 CUDA PyTorch、FFmpeg 和 ffprobe，核对 tools/voice 下两份 requirements。使用独立环境，准备完毕后在 tools/voice/config.local.json 填写实际路径，确认 GPU 可用后再启动。可选 RVC 另配运行时、角色权重及索引。表达识别模型由用户指定。权重齐全不代表后端或 GPU 已通过验收。

## 图像与视频（手动配置）

- ComfyUI 需用户独立安装并准备节点和工作流。按工作流逐个核对 MOSS、Krea2、Anima 的模型、编码器、VAE 和 LoRA；保留 LoRA 同名触发词。单阶段不必安装全链。
- 自备 H3 双采 API JSON，用 JG_H3_TEMPLATE 指向文件，检查 H3 INT8、Turbo v4、文本编码器、音视频 VAE 及自定义节点。需要动漫放大才安装 4x-AnimeSharp.pth。视频合成还需 FFmpeg。云端视频走用户配置的服务。
- 无授权的素材、音色、工作流、商业模型均不自动下载。按来源确认许可和硬件要求。

## 故障处理

pnpm models check <标识> 离线校验大小和 SHA-256。pull 跳过完好文件，使用临时文件，校验通过后才落盘。中断后重新执行，未完成的单个文件会重下。invalid 时保留原文件，用户备份确认后可执行 pnpm models pull memory --repair。Hugging Face 下载依次尝试用户提供的 JG_HF_MIRROR、官方源和 hf-mirror.com，摘要始终固定。下载失败只记录受影响模块，不循环重装全项目。

交付时分别列出基础构建、首页、BGE 推理、各选装模型、引擎和用户配置状态，区分已验证、未选择、待配置和失败。
