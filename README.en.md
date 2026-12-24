<p align="center">
  <img src="docs/assets/jiuguan-banner.svg" width="100%" alt="Jiuguan · A story studio by the lake">
</p>

<p align="center"><a href="README.md">简体中文</a> · <strong>English</strong></p>

<h1 align="center">Jiuguan · From role-play to film</h1>

<p align="center">A local-first workspace for long-form stories, storyboards, voice and video.</p>

<p align="center">
  <a href="https://github.com/conversition/jiuguan/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/conversition/jiuguan?style=flat-square&amp;label=Release&amp;color=e4a556&amp;labelColor=14293e"></a>
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/License-MIT-507f83?style=flat-square&amp;labelColor=14293e"></a>
  <img alt="Node.js 22.22.2" src="https://img.shields.io/badge/Node.js-22.22.2-507f83?style=flat-square&amp;labelColor=14293e">
  <img alt="Windows 10 / 11" src="https://img.shields.io/badge/Windows-10%20%2F%2011-507f83?style=flat-square&amp;labelColor=14293e">
</p>

<p align="center">
  <a href="https://github.com/conversition/jiuguan/releases/latest"><strong>Download</strong></a>　·　
  <a href="#quick-start">Quick start</a>　·　
  <a href="docs/MODELS.md">Models</a>　·　
  <a href="docs/AGENT-自主安装交接.md">Agent setup</a>　·　
  <a href="https://github.com/conversition/jiuguan/issues">Issues</a>
</p>

## One scene, three shots

> “Still open?” someone calls from the boat. A gust catches the lantern by the door. After a long pause, the door opens. “I saved you the window seat.”

![Illustrated storyboard showing a moonlit lake, a lantern and a lakeside inn](docs/assets/three-shots.svg)

*The Window Seat · Original storyboard illustration with sample timing and tracks.*

| Shot | Picture | Sound |
| --- | --- | --- |
| 01 · 0–3 s | A small boat turns toward the shore. | An oar lifts from the water. A voice calls out. |
| 02 · 3–5 s | Lantern light sweeps across the doorframe. | Wind rises. A latch clicks. |
| 03 · 5–9 s | A sliver of warm light falls across the steps. | “I saved you the window seat.” |

Find the scene by conversation turn, drag the timing of an action, or ask the AI to revise just the second shot. Try “Let the lantern swing once more before the latch clicks.” Review the edit alongside the source passage before generating video.

## Inside the studio

| Workspace | What you can do |
| --- | --- |
| **Role-play** | Import character cards, worldbooks and presets. Follow long stories with character state, a plot index and memory retrieval. |
| **Screenplay** | Select a passage, direct or adapt it, then bring the result back to its scene. Switch between prose and script. |
| **Storyboards** | Start with guided steps or switch to advanced controls. Edit one shot, assign references and check costume continuity before finalizing H3 shots. |
| **Illustration** | Connect ComfyUI, choose a style workflow, illustrate a turn or a specific shot and inspect the prompts used at each stage. |
| **Voice** | Organize recordings by character and delivery, audition individual lines and select takes. VoiceStudio handles synthesis with optional RVC conversion. |
| **Editing** | Locate missing assets from the scene overview. Arrange video, dialogue, ambience, foley and your own music on separate tracks, then export one or more scenes. |

**Moving to another PC?** Save your drafts, export a full session package, preview its contents on the second PC and import it. For later transfers, compare progress with an incremental package. Keep packages private. Configure provider credentials and external engines separately on each device.

## Quick start

On Windows 10/11 x64, install Node.js `22.22.2` and pnpm `10.33.0`. [Download the source ZIP](https://github.com/conversition/jiuguan/releases/download/v0.3.0/jiuguan-v0.3.0-clean-source.zip) and extract it into a new folder. Run these commands from the directory containing `package.json`.

```powershell
pnpm public:verify
pnpm install --frozen-lockfile
pnpm build
pnpm smoke
```

Run the clean-source check before the first build. Double-click **一键启动.bat**, configure the Provider panel and import your own character card. The initial library is empty. Chat works without installing any media engines.

<details>
<summary><strong>Optional models and engines</strong></summary>

```powershell
pnpm models list
pnpm models pull memory
pnpm models test memory
```

The offline BGE test checks for a 512-dimensional embedding. See the [model checklist](docs/MODELS.md) for voice weights. Supply compatible local engines, a ComfyUI workflow and an H3 API graph via `JG_H3_TEMPLATE`. FFmpeg is required for film export. See [third-party notices](THIRD_PARTY.md).

</details>

Windows launchers use `%LOCALAPPDATA%\Jiuguan\public-data`. Back up older sessions and migrate using session packages. Data stays on the host PC. Remote providers receive the prompts and context needed for the requests you make.

## Public-safe defaults

The normal chat path works after the user configures a Provider. Experimental autonomous lanes
start fail-closed:

| Capability | v0.3 default |
|---|---|
| Interactive Agent / bounded tool loop | Off |
| Preference and Style model learning | Off |
| Maintenance Harness | Off |
| Context Compiler live Agent execution | Off |
| Maintenance business writes | Unreachable |

No historical test session or authorization window is bundled. Enabling a lane requires an exact
session, a physical-request ceiling, a cost ceiling and a rollback policy.

## Mobile access

The recommended v0.3 mobile path is a browser over Tailscale private HTTPS. Join the PC and phone
to the same tailnet, enable MagicDNS and HTTPS Certificates, then run `私有远程启动.bat`. Jiuguan
does not enable Funnel or public port mapping.

APK source is included, but an APK must be built for the user's exact private HTTPS endpoint and
signing material.

## Documentation

- [Chinese installation and usage guide](docs/安装与使用.md)
- [Autonomous installation-agent handoff](docs/AGENT-自主安装交接.md)
- [Clean release manifest](CLEAN_RELEASE_MANIFEST.md)
- [Security policy](SECURITY.md)
- [Latest release](https://github.com/conversition/jiuguan/releases/latest)

## Contributing and license

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Do not post API keys, private
sessions, character content or raw logs in public issues.

Project code is released under the [MIT License](LICENSE). Third-party components retain their own
licenses and notices.
