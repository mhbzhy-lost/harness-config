---
name: linux-gpu-modes
description: Use when switching or checking Native Ubuntu (5090D, target=linux) GPU service modes — chat mode (llama.cpp Q8_0 + 3 LoRAs, 2 slots) or draw mode (Magnitude 15GB VRAM cap Q4_K_M + ComfyUI). 触发词：聊天模式、画图模式、切换模式、linux 模式、5090D 模式、拉起 llama、拉起画图、启动服务、看当前模式。
---

# Linux（5090D）GPU 双模式切换

Native Ubuntu（`ubuntu-5090d`，RTX 5090 D 32GB）上的 LLM 与生图服务固化为两种互斥模式，统一由远端脚本 `~/run/gpu-mode.sh` 管理。一律通过 `home-connect` MCP 的 `home_exec(target="linux")` 调用，**不要用 `target="wsl"`，不要手拼 ssh，不要手工分别起停服务或改 `magnitude_relay_proxy.py`**。

## 快速命令

```bash
~/run/gpu-mode.sh status   # 查看当前模式、各服务状态、代理上游、LoRA 与显存
~/run/gpu-mode.sh chat     # 切换到聊天模式（超时建议 timeoutSec: 120）
~/run/gpu-mode.sh draw     # 切换到画图模式（超时建议 timeoutSec: 180）
```

## 两种固化模式

| 模式 | 命令 | 运行服务与参数 | 统一代理 `8890 / 8895` 上游 |
| --- | --- | --- | --- |
| **聊天模式** (`chat`) | `~/run/gpu-mode.sh chat` | 停 ComfyUI 与 Magnitude；启动 `llama-qwen4-q8-lora.service`（`~/run/serve-qwen4-q8-lora.sh`）：`yanauto-qwen4-35b-a3b-heretic-q8_0/Qwen4-35B-A3B-Heretic-Q8_0.gguf` + `mmproj-Qwen4-35B-A3B-Heretic-BF16.gguf` + 3 LoRA（`qwen4-35b-a3b-multilingual-fix.gguf`、`Qwen4-35B-A3B-langleak-fix-LoRA-v1.0-F16.gguf`、`Qwen4-35B-A3B-ZhStyle-LoRA-F16.gguf`），并发槽 `-np 2 --kv-unified -c 32768`，监听 `127.0.0.1:8891`（显存约 30.4 GiB） | `127.0.0.1:8891`（无前缀，`/v1/models` 兼容层开启） |
| **画图模式** (`draw`) | `~/run/gpu-mode.sh draw` | 停 `llama-qwen4-q8-lora.service`；启动 `magnitude-serve.service`（`127.0.0.1:10100`），`magnitude memory set --vram-max 15G`，加载 Q4 模型 `local:export-q4_k_m:6ed055872c16`（`Qwen4-35B-A3B-Heretic-Q4_K_M.gguf` + DFlash2 drafter）；启动 ComfyUI（`~/yugang-src/scripts/comfyui/setup.sh start --root ~/comfyui`，监听 `0.0.0.0:8188` 并做在线校验） | `127.0.0.1:10100/inference`（默认兜底模型 `local:export-q4_k_m:6ed055872c16`） |

## 关键文件（远端 `linux`）

- 模式切换脚本：`~/run/gpu-mode.sh`
- 聊天模式启动脚本：`~/run/serve-qwen4-q8-lora.sh`（由 `/etc/systemd/system/llama-qwen4-q8-lora.service` 拉起）
- Magnitude 服务：`/etc/systemd/system/magnitude-serve.service`
- 统一代理环境文件：`~/run/relay-proxy.env`（由 `/etc/systemd/system/magnitude-relay-proxy.service.d/mode.conf` 注入 `magnitude-relay-proxy.service`）

## 边界与排障

- 两种模式互斥，切模式会自动停掉另一侧服务并等待显存回落，无需先手动 stop。
- 画图模式的 `magnitude models load` 为异步加载：脚本返回时 ComfyUI 与代理已就绪，Q4 模型可能在后台继续加载约 30–60 秒；需要确认就绪时执行 `~/.magnitude/bin/magnitude status`。
- 修改聊天模式参数（如更换 LoRA、调整 `-np` 或 `-c`）只改 `~/run/serve-qwen4-q8-lora.sh` 后重跑 `~/run/gpu-mode.sh chat`。
