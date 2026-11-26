---
name: flow-video-generation
description: Use when the user asks to create, generate, extend, upscale, download or combine Google Flow videos (or images) through the google-flow MCP — "faz um vídeo no Flow", "gera um clipe Veo/Omni", "deixa o vídeo mais longo", "continua esse clipe sem corte", "vídeo vertical para Reels/TikTok", "salva no meu projeto Remotion", "junta os vídeos numa cena", "quanto custa", "melhor modelo", "alta resolução".
---

# Generating videos in Google Flow with the MCP

## Overview

The google-flow MCP drives Flow (`flow.google.com`) in its own browser. Every option must match what `flow_inspect_account` reports; the MCP refuses anything else **before** spending credits. All tool arguments are in [tools.md](tools.md).

## Workflow

1. `flow_list_accounts` (or `flow_health` when something already failed: it says exactly what to do next). If `readyForGeneration` is true (also when `sessionRecheckPending` is true), go on: the saved session is re-checked automatically. Only when it is false, or a tool returns `login_required`, follow the connection steps (the user clicks Connect Flow in the extension; stop and wait).
2. `flow_inspect_account` once per conversation. Use only its IDs: `models.video[].id`, `aspectRatiosByMedia.video`, `durationsByMedia.video`, `outputCountsByMedia.video`, upscale options.
3. Map the request to options with the table below and write the prompt. When the cost is unknown or the user asked "quanto custa", call the same tool with `dryRun: true` first: it applies the settings in Flow and returns `creditEstimate`/`estimatedCredits` and `creditsAvailable` without submitting (no job, no credits, no `confirmCreditSpend` needed).
4. Call `flow_generate_video` with `confirmCreditSpend: true` and `maxCredits` = the budget the user approved (for a test, the cheapest quote). A direct request to make the video **is** the authorization; do not stop to ask again. If Flow quotes more than `maxCredits`, the call fails with `credit_limit_exceeded` and nothing is spent: tell the user the quote.
5. `status: "processing"` → poll `flow_job_status {jobId, waitSeconds: 60}` with the same `jobId` until `completed`/`failed`. Never resubmit.
6. Report: final file path(s) from `downloadedFiles`, model, settings, credits (`creditsSpent`, or `creditEstimate` when not measured), and the `jobId`.

Every error says `Charged: yes|no|maybe` and `Next action: …`: follow the next action (see Errors). Never repeat a paid call whose error says `Charged: yes` or `maybe`; poll or download the job instead.

## Mapping the request

| User says | Use |
|---|---|
| "melhor modelo", best quality | the best non-leaving model listed; run `dryRun` and tell the user `creditEstimate` before spending |
| teste, rascunho, testar a ideia | `omni-1-2-flash` + `resolution: "360p"` (4 s by default, 4 credits measured 2026-11-24) + `maxCredits: 4` |
| final de boa qualidade, custo baixo | `veo-3-1-lite` (8 s fixed, 10 credits, omit `durationSeconds`) + `upscale: "highest_available"` |
| vertical, Reels, TikTok, Shorts | `aspectRatio: "9:16"`; horizontal/YouTube → `"16:9"` (video offers only these two) |
| "N segundos" | `durationSeconds` = N only if it is in `durationsByMedia.video` (usually 4, 6, 8, 10) |
| alta resolução, HD, 1080p | `upscale: "highest_available"` (generation is 720p; 1080p is an upscale; 4K is usually upgrade-locked) |
| several takes / variações | `outputs` 2–4 (each output costs credits) |
| same character in every clip / "a Lia de novo" | `ingredients: ["<character name>"]` (from `flow_list_characters`); create it once with `flow_create_character` |
| começa nesta imagem / termina naquela / transição | `startFrame` and optionally `endFrame` (absolute path or project image name): Frames mode |
| próximo take, nova tomada que começa onde a outra parou | `startFrameFromJob: "<previous video jobId>"`: a new clip that starts on the previous clip's last frame (a cut is acceptable) |
| mais longo, continua o mesmo plano, sem corte | `flow_extend_video {jobId}`: Flow continues the same shot (motion and audio carry across). See Extend below |

**Models leaving on 2026-12-05.** Flow lists Omni 1.1 Flash, Veo 3.1 Fast and Veo 3.1 Quality with "Leaving Dec 5" (their IDs now end in `-leaving-dec-5`). Never pick them for new work; use `omni-1-2-flash` (default) or `veo-3-1-lite`. After the date they disappear and a request for them fails with `unsupported_option` before spending.

`flow_inspect_account` reflects the model currently selected in Flow, so a listed duration can still be refused for another model (Veo 3.1 Lite has no duration control at all and renders ~8 s: omit `durationSeconds` for it). If an explicit request cannot be met exactly (`unsupported_option`), say what is offered and let the user choose. Never silently substitute.

## Choosing a model by cost

Measured on the user's PRO plan on 2026-11-03 and 2026-11-24 (balance before/after each job). Flow can change prices: `dryRun` and the job's `creditEstimate` (shown before submit) and `creditsSpent` (measured) are authoritative; `flow_health` returns `live.creditsRemaining`.

| Generation | Credits | Notes |
|---|---|---|
| Image, `nano-banana-2-1` (any ratio, with references or ingredients) | **0** | Good quality, keeps referenced objects and characters. Default for every image, test or final |
| `flow_grid_architect`, default engine (4 shots) | **0** | Storyboards and reference frames for free |
| `flow_create_character` (Nano Banana 2.1) | 0 | |
| Video `omni-1-2-flash`, 4 s (default), **360p** | **4** | Cheapest test of an idea, motion or frames transition (360x640, with audio). Measured 2026-11-24 |
| `flow_extend_video` on an Omni 1.2 360p clip | **4** per segment | +4 s per segment (4 s → 8 s), measured 2026-11-24 |
| Video `omni-1-1-flash-leaving-dec-5`, 4 s, 360p / 720p | 4 / 7 | Leaving 2026-12-05: do not use for new work |
| Video `veo-3-1-lite`, 720p | **10** | ~8 s fixed; best quality per credit (1.25 credit/s), with audio |
| Upscale to 1080p | 0 charged so far | Asynchronous on Flow's servers (see Upscale below) |
| `omni-1-2-flash` at 720p or longer, `nano-banana-pro`, `nano-banana-2-lite` | not measured | `dryRun` gives the quote; Omni 1.2 with Flow's default popover settings quoted 48 credits |

**Animating a character** (most consistent): `flow_create_character` once (0) → `flow_generate_image` with `ingredients: ["<character>"]` for the key pose and setting (0, retry freely) → `flow_generate_video` with `startFrame: "<that image's name or file>"` (Frames mode): test with Omni 360p 4 s (4), final with a 720p model. About 14 credits for a tested 8 s clip. Faster but looser: `flow_generate_video` with `ingredients: ["<character>"]` and the action in the prompt. Not yet verified live: a character ingredient in a video, and Frames mode on Veo 3.1 Lite (Frames was verified with Omni).

Each extra output (`outputs` 2–4) multiplies the cost. Recommended path for a series: test with Omni 1.2 360p (4) → final with Veo 3.1 Lite (10) + `upscale: "highest_available"` → images, characters and grids freely (0).

## Extend (longer clip, same shot)

`flow_extend_video {jobId, prompt, confirmCreditSpend: true}` drives Flow's own Extend in the clip editor: it continues the finished clip of `jobId` with what the prompt says happens next, keeping the look and aspect ratio. One segment per call:

- **N segments** = N calls, each with the previous extend job's `jobId` (it continues that longer version).
- `dryRun: true` opens the editor, checks Extend is enabled and returns the balance; Flow shows **no price** in extend mode, so `maxCredits` cannot be checked there (a real run with `maxCredits` is refused). Tell the user the measured cost (Omni 1.2 360p: 4 credits, +4 s) instead.
- The result is a new version in the clip's **History** (same Flow clip); the gallery keeps showing the original. The MCP downloads the extended version as `<fileName>-<jobId8>.mp4`. Upscale and scenes of an extended version are not supported yet: use the downloaded file.
- `generation_failed` "Audio generation failed… try a different prompt… You will be refunded" happened twice on a second segment on 2026-11-24: nothing was charged; change the prompt (or tell the user) instead of resubmitting the same one.
- `extend_unavailable`: Flow shows Extend disabled (plan or low balance). Nothing was submitted; tell the user.

## Upscale

Flow upscales on its servers ("Upscaling your video… may take several minutes") and delivers the file as a download. Usually 1–2 minutes; it can take much longer, and repeated requests for the same video only queue more work. If the job stays `upscaling`, poll `flow_job_status` (it re-requests the file at most every 5 minutes); never call `flow_upscale_video` again for the same job.

## Keeping a character or avatar consistent

Strongest first; combine them:

1. **Key image per shot**: `flow_generate_image` with `ingredients: ["<character or avatar>"]` (0 credits, retry until the look is approved), then animate it with `startFrame: "<that image's name or file>"`.
2. **Chain clips**: generate each next clip with `startFrameFromJob: "<previous jobId>"` (the MCP extracts the last frame) and, when the end pose matters, an `endFrame`. Keeps wardrobe, light and set continuous across cuts. Verified live: the new clip's first frame equals the previous clip's last frame.
3. **Always pass the same ingredient**, never only a text description.
4. **Fixed descriptors**: repeat the same short wardrobe/hair/set description in every prompt; change only the action.
5. **One project and one model per series**: Omni and Veo render faces differently.
6. **Pre-production with `flow_grid_architect`** (0 credits): a consistent 4/9-shot storyboard whose frames become the `startFrame`s.

## Avatars

A Flow **avatar** is the user themself: an experimental feature that captures their face and voice from a short selfie video recorded in their own browser (Characters → "Create my avatar"; English only, may need several attempts). The MCP cannot create one (it needs the user's camera and microphone). Once it exists it is listed under Avatars in the asset picker, so `ingredients: ["<avatar name>"]` should use it like a character; this, its voice in generated clips, Portuguese speech and its cost are not verified yet — say so and report `creditEstimate`.

## Files and paths

- `outputDirectory` must be **absolute in the server's OS**. The server normally runs on Windows: use `D:\projetos\app\public\videos`, not `/mnt/d/...` or a relative path.
- `fileName` is a **stem without extension**. The MCP saves `<fileName>-<jobId first 8>.mp4`; with an upscale it saves `<fileName>-<jobId first 8>-<factor>.mp4` (e.g. `-1080p`) instead, plus a `<...>.flow.json` manifest. Always read the real path from `downloadedFiles` before telling the user (e.g. for Remotion's `staticFile('videos/<that name>')`).
- If the requested upscale is not offered, `flow_generate_video` still delivers the original and sets `upscaleError` on the job; tell the user which resolution they got.
- `referenceFiles` (absolute paths) become ingredients of the prompt: say in the prompt how to use them ("the mug from the reference"). Each upload is also added to the project's assets.

## Finding earlier videos

No tool lists past jobs, but jobs persist across sessions. Every `*.flow.json` manifest next to a download is the full job: `id` (the `jobId`), `prompt`, `createdAt`, `flowProjectUrl`, `downloadedFiles`. All jobs are also stored as `<jobId>.json` in the MCP data directory (`%LOCALAPPDATA%\flow-mcp\jobs` on Windows; from WSL `/mnt/c/Users/<user>/AppData/Local/flow-mcp/jobs`). Search the user's output folder first; if several jobs match, ask which one.

## Scenes

`flow_create_scene {videoJobIds: [...], name?}` puts generated clips, in order, into a new Flow scene timeline inside their project; `flow_download_scene {sceneName, flowProject: <flowProjectUrl>, outputDirectory}` exports it as one MP4. Neither spends credits. All jobs must come from the same Flow project: when a new clip will join an earlier one, generate it with `flowProject` set to the earlier job's `flowProjectUrl`.

"Junta/combina os vídeos" for a project the user edits locally (Remotion, Premiere, a folder) means one file: combine the downloaded MP4s there (e.g. Remotion `<Series>`). "Cena no Flow" means `flow_create_scene`. If it is unclear which they want, ask.

## Prompt recipe

One paragraph: subject + action, setting, camera (shot type and movement), lighting/mood, style, and audio if wanted (Veo/Omni generate sound). Write it in the user's language or English; keep the requested duration plausible for the action.

## Errors

Every error text has `Charged:` (`no` = nothing billed; `yes` = the generation was billed, never repeat it; `maybe` = do not resubmit before checking) and `Next action:` (`retry`, `fix_request`, `reconnect`, `poll_job`, `download_again`, `wait_and_retry`, `update_mcp`, `report`), plus `Job:` when a job exists. A failed job stores the same `charged`/`nextAction`.

| Error | Do |
|---|---|
| `unsupported_option` | Nothing was submitted. Offer the listed alternatives. |
| `credit_limit_exceeded` | Nothing was submitted. Tell the user Flow's quote; raise `maxCredits` only with their OK, or pick a cheaper setting. |
| `extend_unavailable` | Nothing was submitted. Flow disables Extend for this account (plan or balance). |
| `login_required` / `flow_access_unavailable` | Reconnect via the begin/complete tools; never use browser automation. |
| `generated_asset_not_found` / `job_asset_identity_missing` | Report it; never download a different gallery item. |
| `download_failed` with a ready job (`Charged: yes`, `Next action: download_again`) | Retry `flow_download_job` with the same `jobId`; never generate again. |
| `generation_failed` with "Flow is experiencing high demand… You will be refunded" | Temporary Flow capacity problem; credits are refunded. Wait a few minutes and submit once more. |
| `ui_changed` or repeated unexplained failures | Call `flow_health {deep: true}` and follow its `nextAction`. |
