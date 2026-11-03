---
name: flow-video-generation
description: Use when the user asks to create, generate, upscale, download or combine Google Flow videos (or images) through the google-flow MCP — "faz um vídeo no Flow", "gera um clipe Veo/Omni", "vídeo vertical para Reels/TikTok", "salva no meu projeto Remotion", "junta os vídeos numa cena", "melhor modelo", "alta resolução".
---

# Generating videos in Google Flow with the MCP

## Overview

The google-flow MCP drives Flow (`flow.google.com`) in its own browser. Every option must match what `flow_inspect_account` reports; the MCP refuses anything else **before** spending credits. All tool arguments are in [tools.md](tools.md).

## Workflow

1. `flow_list_accounts`. If `readyForGeneration` is true (also when `sessionRecheckPending` is true), go on: the saved session is re-checked automatically. Only when it is false, or a tool returns `login_required`, follow the connection steps (the user clicks Connect Flow in the extension; stop and wait).
2. `flow_inspect_account` once per conversation. Use only its IDs: `models.video[].id`, `aspectRatiosByMedia.video`, `durationsByMedia.video`, `outputCountsByMedia.video`, upscale options.
3. Map the request to options with the table below, write the prompt, then call `flow_generate_video` with `confirmCreditSpend: true`. A direct request to make the video **is** the authorization; do not stop to ask again.
4. `status: "processing"` → poll `flow_job_status {jobId, waitSeconds: 60}` with the same `jobId` until `completed`/`failed`. Never resubmit.
5. Report: final file path(s) from `downloadedFiles`, model, settings, `creditEstimate`, and the `jobId`.

## Mapping the request

| User says | Use |
|---|---|
| "melhor modelo", best quality | `veo-3-1-quality` if listed; otherwise the highest Veo 3.1 variant listed |
| fast / cheap / rascunho / teste | `omni-1-1-flash` (cheapest; ~7 credits for 4 s x1) |
| vertical, Reels, TikTok, Shorts | `aspectRatio: "9:16"`; horizontal/YouTube → `"16:9"` (video offers only these two) |
| "N segundos" | `durationSeconds` = N only if it is in `durationsByMedia.video` (usually 4, 6, 8, 10) |
| alta resolução, HD, 1080p | `upscale: "highest_available"` (generation is 720p; 1080p is an upscale; 4K is usually upgrade-locked) |
| several takes / variações | `outputs` 2–4 (each output costs credits) |

`flow_inspect_account` reflects the model currently selected in Flow, so a listed duration can still be refused for another model (Veo 3.1 Lite has no duration control at all and renders ~8 s: omit `durationSeconds` for it). If an explicit request cannot be met exactly (`unsupported_option`), say what is offered and let the user choose. Never silently substitute.

## Files and paths

- `outputDirectory` must be **absolute in the server's OS**. The server normally runs on Windows: use `D:\projetos\app\public\videos`, not `/mnt/d/...` or a relative path.
- `fileName` is a **stem without extension**. The MCP saves `<fileName>-<jobId first 8>.mp4`; with an upscale it saves `<fileName>-<jobId first 8>-<factor>.mp4` (e.g. `-1080p`) instead, plus a `<...>.flow.json` manifest. Always read the real path from `downloadedFiles` before telling the user (e.g. for Remotion's `staticFile('videos/<that name>')`).
- If the requested upscale is not offered, `flow_generate_video` still delivers the original and sets `upscaleError` on the job; tell the user which resolution they got.
- `referenceFiles` (absolute paths) become ingredients of the prompt: say in the prompt how to use them ("the mug from the reference"). Each upload is also added to the project's assets.

## Finding earlier videos

No tool lists past jobs, but jobs persist across sessions. Every `*.flow.json` manifest next to a download is the full job: `id` (the `jobId`), `prompt`, `createdAt`, `flowProjectUrl`, `downloadedFiles`. All jobs are also stored as `<jobId>.json` in the MCP data directory (`%LOCALAPPDATA%\flow-mcp\jobs` on Windows; from WSL `/mnt/c/Users/<user>/AppData/Local/flow-mcp/jobs`). Search the user's output folder first; if several jobs match, ask which one.

## Scenes

`flow_create_scene {videoJobIds: [...], name?}` puts generated clips, in order, into a new Flow scene timeline inside their project (the user opens it at the job's `flowProjectUrl` → Scenes). It spends no credits and produces no file. All jobs must come from the same Flow project: when a new clip will join an earlier one, generate it with `flowProject` set to the earlier job's `flowProjectUrl`.

"Junta/combina os vídeos" for a project the user edits locally (Remotion, Premiere, a folder) means one file: combine the downloaded MP4s there (e.g. Remotion `<Series>`). "Cena no Flow" means `flow_create_scene`. If it is unclear which they want, ask.

## Prompt recipe

One paragraph: subject + action, setting, camera (shot type and movement), lighting/mood, style, and audio if wanted (Veo/Omni generate sound). Write it in the user's language or English; keep the requested duration plausible for the action.

## Errors

| Error | Do |
|---|---|
| `unsupported_option` | Nothing was submitted. Offer the listed alternatives. |
| `login_required` / `flow_access_unavailable` | Reconnect via the begin/complete tools; never use browser automation. |
| `generated_asset_not_found` / `job_asset_identity_missing` | Report it; never download a different gallery item. |
| `download_failed` with a ready job | Retry `flow_download_job` with the same `jobId`. |
