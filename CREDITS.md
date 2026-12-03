# Credits

Everything here was used as published, under its own license. Versions are the ones pinned in the lock files.

## Libraries

| What | License | Where it is used |
|---|---|---|
| [Bun](https://bun.sh) 1.3 (runtime, `bun:sqlite`, bundler) | MIT | the coordinator in `server/`, the build of `web/` |
| [Anthropic TypeScript SDK](https://github.com/anthropics/anthropic-sdk-typescript) `@anthropic-ai/sdk` 1.16.0, with its dependencies `@opentelemetry/api`, `json-schema-to-ts`, `ts-algebra`, `standardwebhooks`, `@stablelib/base64`, `fast-sha256` | MIT / Apache-2.0 | `server/orchestrator/llm.ts` |
| [naga](https://github.com/gfx-rs/wgpu/tree/trunk/naga) 30.0.2 and its dependencies (`codespan-reporting`, `bit-set`, `indexmap`, `hashbrown` and others in `Cargo.lock`) | MIT OR Apache-2.0 | WGSL validation and WGSL to Metal Shading Language translation, `server/gpu/translator` |
| [serde_json](https://github.com/serde-rs/json) | MIT OR Apache-2.0 | `server/gpu/translator` |
| [Uzu](https://github.com/trymirai/uzu) 0.7.7 by Mirai | MIT | on-device inference on Macs, `apple/NightshiftKit/Sources/NightshiftLLM/MiraiEngine.swift` |
| [swift-argument-parser](https://github.com/apple/swift-argument-parser) 1.8.2 (pulled in by Uzu) | Apache-2.0 | dependency of Uzu |
| Apple frameworks: SwiftUI, Metal, MetalKit, Foundation Models, Core Image, ImageIO | Apple SDK license | the app and `NightshiftKit` |
| WebGPU (browser API) | | the join page's kernel runner, `web/gpu.ts` |

## Models

| Model | Provider | Used for |
|---|---|---|
| Claude (`claude-sonnet-5-5` by default for planning and the final answer, `claude-haiku-5-5` for fast steps such as the acceptable-use gate; `claude-opus-5-5` selectable with `ORCH_MODEL`) | Anthropic, through the Anthropic API | the orchestrator, `server/orchestrator/` |
| Qwen3.5 4B, 2B and 0.8B (`trymirai/Qwen3.5-4B-M`, `-2B-M`, `-0.8B-M`) by the Alibaba Qwen team, packaged by Mirai | run locally through Uzu | `read` and `research` jobs on Macs |
| Apple's on-device foundation model (`SystemLanguageModel`) | Apple, Foundation Models framework | `read` jobs on iPhone and iPad |
| DeepSeek `deepseek-4-1-flash-1017`, with Zhipu GLM `glm-5-4` as fallback | DeepSeek and Zhipu, served by Verda's inference API | the guaranteed tier, `server/verda/` |

## Services

| Service | Used for |
|---|---|
| [Keenable](https://keenable.ai) | web search and page fetch for every device, through the coordinator's proxy, `server/keenable.ts` |
| [Creem](https://creem.io) | credit packs, checkout, customers, credit wallets, usage meters and webhooks, `server/creem/` |
| [Verda](https://verda.com) | guaranteed-tier inference, `server/verda/` |
| [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) (`cloudflared`) | exposing the local coordinator to phones and other Macs, `scripts/lib.sh` |

## Tools

[XcodeGen](https://github.com/yonaskolb/XcodeGen) (MIT) generates `apple/Nightshift.xcodeproj` from `apple/project.yml`. `jq`, `qrencode` and `qrcode-terminal` are used by the scripts in `scripts/` when installed.

## Design

The look takes its world from the NS27 Arctic Express event poster. No artwork, logo or lettering from the poster is included.
