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
| Veo 3.1 Lite (2026-11-03) | 9:16 clip with inline `highest_available` upscale delivered at 1080x1920, ~8 s, AAC audio (10 credits). Veo 3.1 Lite exposes no duration control: `durationSeconds` is refused before submission |
| Multiple outputs | `outputs: 2` image job tracked and downloaded both tiles (`-1.jpg`, `-2.jpg`) |
| Reference uploads | Prompt references (asset picker → Upload media → Add to prompt), character from one uploaded photo, Grid Architect global reference — all preserved the referenced object |
| Project selection | `flowProject` by dashboard name and by project URL |
| Inline upscale refusal | `upscale: "4k"` on a plan without 4K delivered the original clip with `upscaleError`, job `completed` |
| Fresh connection → restart (2026-11-03) | New account connected through the extension, then a new MCP process reopened its profile headless and reached the workspace without signing in again |
| Session self-healing | An account demoted to `needs_reconnect` was re-verified on its next use and returned to `connected` without the extension |
| `flow_health` (2026-11-03) | Quick and deep live checks: login confirmed in 1.6 s, every generation control present, 1,009 credits read |
| Ingredients by name | Image with the character "Barista Lia" kept her look (glasses, curly hair, green apron) |
| Frames + 360p | Omni 4 s from a local start image to a project end image: first and last frames match, 640x360, 4 credits estimated and measured |
| `flow_download_scene` | "Cena teste cafe" exported as one MP4 |
| Grid Architect cost | 4-shot Cinematic Movie grid with the default engine (Nano Banana 2 → 2.1): 0 credits measured |
| Clip chaining (`startFrameFromJob`) | Clip B started exactly on clip A's last frame (4 credits each, Omni 360p); A was located by its durable `video-id` after its URL keys were removed |
| Flow capacity failure | "Flow is experiencing high demand… you will be refunded" detected and reported; no credits spent |

## Pending validation

- [ ] **Veo 3.1 Fast/Quality.** Only Lite and Omni were generated; confirm their duration controls and cost.
- [ ] **Upscale delivery and cost.** Flow upscales on its servers ("Upscaling your video… may take several minutes") and delivers the file as a browser download. Two 9:16 upscales arrived in 1–2 minutes; a 16:9 4 s clip requested three times (MCP plus two diagnostics) had not arrived after 30+ minutes, and no credits were charged by any request. Jobs now stay `upscaling` and `flow_job_status` re-requests the download at most every 5 minutes; confirm a slow upscale is eventually delivered and whether Flow ever charges for it.
- [ ] **Language-independent UI** (low priority: the account's Flow UI is kept in English). Text selectors such as "Start generation", "Add to prompt", "Upload media" and "Done" assume English.

## Next

- [ ] Image upscale (1K original, 2K upscaled in the image Download menu).
- [ ] Avatars: verify `ingredients` with an avatar, its voice (the user's own?), Portuguese speech and cost; consider a voice parameter for characters ("Select a voice").
- [ ] Older video jobs recorded before `video-id` (2026-11-03) cannot be located once their URL tokens rotate; regenerate them if needed.
- [ ] Optional cleanup tool for test artifacts (scenes, characters, remixed tools) created in a dedicated project.
