# google-flow MCP tools (v0.3.0)

`accountId` is optional everywhere: omit it to use the verified default account. Tools marked 💳 spend Flow credits and require `confirmCreditSpend: true`.

## Account

| Tool | Arguments | Notes |
|---|---|---|
| `flow_help` | — | Capability guide; no browser. |
| `flow_list_accounts` | — | `readyForGeneration`, `defaultAccountId`, `agentInstruction`. Call first. |
| `flow_begin_account_connection` | `label?` | Returns `connectionId`. Stop: the user clicks **Connect Flow** in the extension and replies. |
| `flow_complete_account_connection` | `connectionId`, `userConfirmedSessionSent: true`, `waitForAccountSelectionSeconds?` | Only after the user confirms "Session sent". A Google chooser opens; the user picks the account. |
| `flow_login_bridge_status` | — | Connection diagnostic only. |
| `flow_inspect_account` | — | Live options: `models.{image,video}[].id`, `aspectRatiosByMedia`, `outputCountsByMedia`, `durationsByMedia`, `videoResolutions`, `videoModes`, `creditEstimateByMedia` (cost at the current popover settings), `availableUpscales` (from the newest video in the project). |

## Generation

| Tool | Arguments | Notes |
|---|---|---|
| 💳 `flow_generate_video` | `prompt`, `model` (id or `ui-default`), `aspectRatio` (`16:9`/`9:16`/`ui-default`), `durationSeconds?`, `outputs` 1–4, `referenceFiles[]` (absolute), `upscale` (`none`/`1080p`/`highest_available`), `outputDirectory` (absolute), `fileName?` (stem), `download` (default true), `flowProject?` (dashboard name or project URL), `timeoutSeconds` (default 600) | Returns the job after a short wait. `creditEstimate` shows the cost Flow displayed (e.g. Omni 4 s x1 = 7, Veo 3.1 Lite x1 = 10). A refused inline upscale leaves `upscaleError` and delivers the original. |
| 💳 `flow_generate_image` | same without `durationSeconds`/`upscale`; ratios `16:9`, `4:3`, `1:1`, `3:4`, `9:16` | Image models: `nano-banana-2-1` (0 credits at the time of writing), `nano-banana-pro`, `nano-banana-2-lite`. |
| `flow_job_status` | `jobId`, `waitSeconds?` (0–60) | Poll until `completed`/`failed`; finalizes the authorized download. |
| 💳 `flow_upscale_video` | `jobId`, `factor` (`1080p`, `highest_available`…), `timeoutSeconds` | Job must be `ready`/`completed`. Adds `<stem>-<jobId8>-<factor>.mp4` to `downloadedFiles`. A refused factor leaves the job intact. |
| `flow_download_job` | `jobId` | Re-download the job's exact assets (also works after a failed download). |

Job statuses: `configuring` → `submitted` → `processing` → `ready` → `completed`; `upscaling` while an upscale runs; `failed`/`needs_attention` are terminal.

## Characters, scenes, tools

| Tool | Arguments | Notes |
|---|---|---|
| 💳 `flow_create_character` | `description`, `name?`, `referenceImages[]?` (at most one absolute path), `model?` | Without a photo, generates the portrait from the description; with one photo, builds the character from it and stores the description as Character info. Names it and saves it: `status: "created"` + `characterId`. |
| `flow_list_characters` | — | Characters in the current project. |
| `flow_create_scene` | `videoJobIds[]` (same project, in order), `name?` | New scene timeline from generated clips. No credits, no file. |
| 💳 `flow_grid_architect` | `themePrompt`, `engine?` (`Nano Banana 2`/`Nano Banana Pro`), `ratio?`, `visualLogic?` (`Ultra Realistic`, `Cinematic Movie`, `Film Noir`, `Anime / Manga`, `Style from References`), `shotCount?` (4 or 9), `referenceFiles[]?`, `outputDirectory?`, `fileName?`, `timeoutSeconds` | Consistent shot grid; `downloadedFile` when `outputDirectory` is set. Useful as storyboard or reference frames before video. |
| `flow_list_tools` | — | My Tools, Community and Templates. |
| `flow_discover_ui` | `section` (`main`, `project`, `characters`, `newCharacter`, `scenes`, `tools`, `createTool`, `gridArchitect`) | Diagnostics when a tool reports `ui_changed`. |
