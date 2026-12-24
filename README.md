<p align="center">
  <img src="docs/assets/jiuguan-banner.svg" width="100%" alt="酒馆 Jiuguan · 月下湖畔的故事工坊">
</p>

<p align="center"><strong>简体中文</strong> · <a href="README.en.md">English</a></p>

<h1 align="center">酒馆 · 把角色对话写成剧本，剪成影片</h1>

<p align="center">在自己的电脑上写长篇故事，给角色配音，让每一幕都有画面。</p>

<p align="center">
  <a href="https://github.com/conversition/jiuguan/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/conversition/jiuguan?style=flat-square&amp;label=Release&amp;color=e4a556&amp;labelColor=14293e"></a>
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/License-MIT-507f83?style=flat-square&amp;labelColor=14293e"></a>
  <img alt="Node.js 22.22.2" src="https://img.shields.io/badge/Node.js-22.22.2-507f83?style=flat-square&amp;labelColor=14293e">
  <img alt="Windows 10 / 11" src="https://img.shields.io/badge/Windows-10%20%2F%2011-507f83?style=flat-square&amp;labelColor=14293e">
</p>

<p align="center">
  <a href="https://github.com/conversition/jiuguan/releases/latest"><strong>下载最新版本</strong></a>　·　
  <a href="#快速开始">快速开始</a>　·　
  <a href="docs/MODELS.md">模型清单</a>　·　
  <a href="docs/AGENT-自主安装交接.md">交给 Agent 安装</a>　·　
  <a href="https://github.com/conversition/jiuguan/issues">反馈</a>
</p>

## 从一段对话到一幕戏

> 「今晚还接客吗？」船上的人朝岸边喊。风把门口的灯吹得直晃。过了一会儿，木门开了，里面的人说：「给你留了靠窗的位置。」

![原创分镜示意，月下的湖面、摇晃的灯笼与亮着灯的酒馆](docs/assets/three-shots.svg)

*《靠窗的位置》 · 原创分镜示意，时长与音轨仅作演示。*

| 镜头 | 画面和表演 | 声音 |
| --- | --- | --- |
| 01　远景 · 0–3 秒 | 小船划进月光里，船头转向岸边。 | 桨叶出水，远处传来问话。 |
| 02　特写 · 3–5 秒 | 灯笼向左摆了一下，光扫过门框。 | 风声渐强，门闩轻响。 |
| 03　中景 · 5–9 秒 | 门开了一条缝，暖光照到台阶上。 | 「给你留了靠窗的位置。」 |

在 **剧本演绎** 里按回合找到这一幕，拖动动作的起止时间。想让等待更久一点？选中第二镜，告诉 AI「灯再晃一次，门闩晚半秒响」。在同一幕里核对改稿、挑选参考图、试听对白，再决定哪些镜头值得生成视频。

## 创作工作台

| 想做什么 | 在酒馆里怎么做 |
| --- | --- |
| 📖 **写长篇故事** | 导入角色卡、世界书和预设，按会话调整正文提取规则。通过剧情索引、人物状态和记忆检索接续前文。 |
| 🎭 **改编一段正文** | 从正文选区进入导演或改编创作，将结果回填到对应段落。在正文和剧本之间切换，保留原文供对照。 |
| 🎬 **打磨分镜** | 先用简单布局按步骤制作，再切换到专业布局微调。逐镜修改提示词、管理参考图、核对人物与服饰连续性，定稿 H3 分镜。 |
| 🖼️ **为本幕配图** | 从画风库选择工作流，连接 ComfyUI。可选正文末尾自动配图，或在分镜里手动出图、追溯各阶段提示词。 |
| 🎙️ **给角色选声音** | 在声音工坊整理参考录音，按人物和语气选样。逐句试听、替换并保存，声音合成接入 VoiceStudio，可选 RVC 转换。 |
| 🎞️ **剪成一段影片** | 在制作总览定位缺图、缺音或待处理的镜头。将画面、对白、环境音、拟音和自备音乐放到多轨时间轴，按幕导出或跨幕合片。 |

**换电脑继续创作**　先保存剧本、声音和剪辑草稿，再导出完整会话包。新设备可预览包含的对话、素材和向量数据，确认后导入。已有同一会话时可用增量更新包核对进度。请妥善保管会话包，在新设备单独配置 Provider、密钥和外部引擎。

## 快速开始

**只想体验对话？** 在 Windows 10 / 11 x64 上准备 Node.js `22.22.2` 和 pnpm `10.33.0`。[下载源码 ZIP](https://github.com/conversition/jiuguan/releases/download/v0.3.0/jiuguan-v0.3.0-clean-source.zip)，解压到新目录，在包含 `package.json` 的文件夹打开 PowerShell。

```powershell
pnpm public:verify
pnpm install --frozen-lockfile
pnpm build
pnpm smoke
```

首次清洁检查在构建前运行。验收通过后双击 **一键启动.bat**，进入 **Provider** 填写模型、接口地址和密钥，再导入自己的角色卡。首次打开时素材库为空，绘图、语音和视频引擎都可以稍后配置。

> [!TIP]
> **交给安装 Agent**　将这句话发给它即可。
>
> 请阅读 [模型清单](docs/MODELS.md) 和 [安装交接说明](docs/AGENT-自主安装交接.md)，完成基础安装与空白环境验收。下载并离线验证 BGE。跳过未选择的创作引擎，不发送真实对话。

<details>
<summary><strong>按需安装模型与创作引擎</strong></summary>

```powershell
pnpm models list
pnpm models pull memory
pnpm models test memory
```

- **语义记忆**　BGE 约 24 MB，验收应输出 512 维向量。PostgreSQL 与 pgvector 可选。
- **声音**　可按需拉取 OmniVoice、Whisper small、Silero VAD。CAMPPlus 校验用户自备文件。将 `tools/voice/config.example.json` 复制为同目录的 `config.local.json`，按本机环境配置引擎。
- **图片与视频**　在 `art-library/config.json` 配置 ComfyUI。通过 `JG_H3_TEMPLATE` 指定自备的兼容 API 工作流，素材目录可通过 `JG_MEDIA_ROOTS` 指定。合片需要 FFmpeg。

详见 [模型与引擎清单](docs/MODELS.md) 和 [第三方声明](THIRD_PARTY.md)。

</details>

<details>
<summary><strong>从 Git 安装、旧版迁移和本机端口</strong></summary>

```powershell
git clone https://github.com/conversition/jiuguan.git
Set-Location jiuguan
```

按上面的首次安装步骤继续。开发页面默认使用 `http://localhost:5173`，API 使用 `http://127.0.0.1:17800`。双击 `停止.bat` 停止服务。

Windows 公开版默认数据目录为 `%LOCALAPPDATA%\Jiuguan\public-data`。升级前请先备份，用会话包迁移旧数据。请勿同时运行占用相同端口的版本。

</details>

## 本地数据与手机访问

会话与素材保存在自己的电脑上。选择远程模型时，请求内容及所需上下文会发送给相应服务方。公开版默认关闭实验性自主 Agent 通道。主对话可在配置 Provider 后使用。

电脑和手机加入同一个 Tailscale 私有网络后，开启 MagicDNS 和 HTTPS Certificates。在电脑运行 `私有远程启动.bat`，用手机浏览器打开显示的 HTTPS 地址，输入一次性配对码，即可访问电脑上的同一份会话。详见 [安装与使用](docs/安装与使用.md)。

## 开发者入口

<details>
<summary><strong>查看主对话与 Agent 执行路径</strong></summary>

```mermaid
flowchart LR
    U[电脑 / 手机 / APK] --> API[会话 API]
    API --> CC[Context Compiler<br/>角色 · 世界书 · 记忆 · Skill]
    CC --> MAIN[主对话模型]
    MAIN --> COMMIT[幂等提交与会话快照]

    API --> PR[PolicyRouter]
    PR -. 精确授权 + hard signal .-> H[Bounded Harness]
    H --> T[白名单工具<br/>查询记忆 · 世界书 · 变量沙箱]
    T --> P[Typed Proposal]
    P --> G[Schema · Provenance · Revision CAS]
    G --> COMMIT

    COMMIT --> SQL[(SQLite<br/>业务真值)]
    COMMIT -. 可重建语义索引 .-> PG[(PostgreSQL / pgvector)]
    COMMIT -. 按配置执行后台任务 .-> L[Learning / Maintenance]

    classDef primary fill:#6d28d9,color:#fff,stroke:#a78bfa;
    classDef safe fill:#0f172a,color:#e2e8f0,stroke:#475569;
    classDef store fill:#713f12,color:#fef3c7,stroke:#f59e0b;
    class API,CC,MAIN,H primary;
    class PR,T,P,G,L safe;
    class SQL,PG store;
```

| 能力 | 首次启动状态 |
|---|---|
| 主对话 | 配置 Provider 后可用 |
| Interactive Agent / 工具循环 | 关闭 |
| Preference / Style 模型学习 | 关闭 |
| Maintenance Harness | 关闭 |
| Context Compiler 实时 Agent 执行 | 关闭 |
| Maintenance 正式业务写入 | 不可达 |

开启实验 Lane 前，应明确指定会话、物理请求上限、费用上限、失败是否计数以及回滚方案。
自动安装 Agent 必须遵守 [自主安装交接协议](docs/AGENT-自主安装交接.md)。

</details>

<details>
<summary><strong>查看源码目录</strong></summary>

```text
apps/
  web/                 React 对话前端
  server/              会话 API、认证、Agent 编排与投放治理
  mobile/              Capacitor / Android 容器
  commandcode-proxy/   CommandCode 反代核心
packages/
  core/                角色卡、世界书、预设等领域模型与资产路径
  session/             会话状态机、回合提交与上下文装配入口
  prompt/              上下文计划、装配、预算与 Skill 编译
  memory/              SQLite / PostgreSQL 记忆层与人物权威记忆
  skill-hub/           Skill 源码、发布账本与采纳证据
  agent-policy/        PolicyRouter、Lane rollout 与质量策略
  harness/             有界 Harness 与工具白名单
  agent-closure/       Agent 闭环评估合同
  plugin/              插件宿主与运行边界
  proxy/               Provider 抽象
  variable/ sandbox/   变量桥与沙箱
plugins/
  commandcode-provider/ 第一方 Provider 源码
tools/
  models.mjs smoke.mjs 模型管理与启动验收
  cli/                 管理与诊断工具
  architecture/        跨包边界门禁
  build/               运行时构建
  release/             发布、APK 与清洁门禁
  windows/             本地/私有启动配置
```

</details>

[贡献指南](CONTRIBUTING.md) · [安全反馈](SECURITY.md) · [发布清单](CLEAN_RELEASE_MANIFEST.md) · [MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY.md)

Jiuguan 的角色卡与世界书工作流受到 SillyTavern 启发。项目独立开发。提交问题时请隐藏密钥、会话内容与原始日志。
