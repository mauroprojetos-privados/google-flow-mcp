# Roadmap

Status of Google Flow MCP after the migration to `https://flow.google.com/` (v0.3.0, 2026-11-03).

## Validated live (v0.3.0)

Run against a real PRO account through Windows Chrome, headless managed Chromium:

| Area | Result |
|---|---|
| Account connection (bridge + Google chooser) | Dashboard on flow.google.com recognized as the workspace |
| `flow_inspect_account` | Image/video models, ratios, output counts, video durations (4/6/8/10 s), resolutions (360p/720p), modes (Frames/Ingredients), credit estimates |
| `flow_generate_image` | Nano Banana 2.1, 1:1, x1 generated and downloaded (0 credits) |
| `flow_generate_video` | Omni 1.1 Flash, 9:16 and 16:9, 4 s, x1 generated and downloaded as MP4 (7 credits each) |
| `unsupported_option` guard | Duration 5 s refused before submission, with the offered values |
| `flow_upscale_video` | 1080p upscale of a 9:16 clip downloaded at 1080x1920 |
| `flow_create_character` / `flow_list_characters` | Named character created, portrait rendered, saved with Done, listed |
| `flow_create_scene` | Scene assembled from a generated video and renamed |
| `flow_grid_architect` | 4-shot Cinematic Movie grid completed and saved |
| `flow_list_tools` / `flow_discover_ui` | My Tools, Community, Templates listed; sections scanned |
| Session persistence | Signed-in session survived 15+ consecutive managed-browser restarts |

## Pending validation

- [ ] **Fresh connection → restart.** Run `flow_begin_account_connection` → Connect Flow → `flow_complete_account_connection`, then `flow_inspect_account` in a new MCP process. Confirms that the graceful `Browser.close` fix keeps the session after the post-login restart (the restart path was only validated with a profile that had already been closed cleanly).
- [ ] **Reference uploads.** `flow_generate_video`/`flow_generate_image` with `referenceFiles`, `flow_create_character` with `referenceImages` (the Upload control), and `flow_grid_architect` with `referenceFiles` (Global References). None were exercised on the new UI.
- [ ] **Credit cost of upscale and Grid Architect.** Flow shows no estimate before these run; record the real cost from the account's credit balance.
- [ ] **Veo 3.1 models.** Only Omni 1.1 Flash was generated; run one Veo 3.1 Lite/Fast clip and confirm model selection, duration and download.
- [ ] **Multiple outputs.** `outputs: 2+` for video and image (tracking several new tiles from one submission).
- [ ] **Language-independent UI.** The account ran in English; verify a pt-BR/es Flow UI (model menu, credit line, scene placeholder "Creating...", character name field).
- [ ] **Project selection.** `flowProject` by dashboard name and by project URL (a previous job's `flowProjectUrl`, added for scenes that join clips across sessions); also with a non-English dashboard.
- [ ] **Inline upscale refusal.** `flow_generate_video` with an upscale factor the clip does not offer: the job must stay recoverable (`flow_download_job`, `flow_upscale_video`).

## Next

- [ ] Expose Frames/Ingredients video modes and 360p/720p resolution as generation parameters (read by `flow_inspect_account`, not yet selectable).
- [ ] Image upscale (1K original, 2K upscaled in the image Download menu).
- [ ] Read the remaining credit balance so tools can report the real spend per job.
- [ ] Optional cleanup tool for test artifacts (scenes, characters, remixed tools) created in a dedicated project.
