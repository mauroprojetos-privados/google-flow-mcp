# google-flow MCP tools (v0.4.0)

`accountId` is optional everywhere: omit it to use the verified default account. Tools marked 💳 spend Flow credits and require `confirmCreditSpend: true`.

`flow_generate_video`, `flow_generate_image` and `flow_extend_video` also take:

- `dryRun` (default false): apply the settings in Flow and return `{dryRun: true, submitted: false, creditEstimate, estimatedCredits, creditsAvailable, maxCredits, withinLimit, settings, notes}` without submitting. No job, no credits, `confirmCreditSpend` not needed.
- `maxCredits?`: refuse with `credit_limit_exceeded` (nothing spent) when Flow's quote is higher, or when Flow shows no quote (extend mode never shows one).

Every error text ends with `Charged: yes|no|maybe`, `Next action: …` and `Job: <id>` when there is one; failed jobs store `charged` and `nextAction`.

## Account

| Tool | Arguments | Notes |
|---|---|---|
| `flow_help` | — | Capability guide; no browser. |
| `flow_list_accounts` | — | `readyForGeneration`, `defaultAccountId`, `agentInstruction`. Call first. |
| `flow_begin_account_connection` | `label?` | Returns `connectionId`. Stop: the user clicks **Connect Flow** in the extension and replies. |
| `flow_complete_account_connection` | `connectionId`, `userConfirmedSessionSent: true`, `waitForAccountSelectionSeconds?` | Only after the user confirms "Session sent". A Google chooser opens; the user picks the account. |
| `flow_login_bridge_status` | — | Connection diagnostic only. |
| `flow_health` | `live?` (default true), `deep?` | `status` (`ok`, `needs_login`, `access_unavailable`, `no_account`, `browser_missing`, `ui_changed`, `error`), `summary`, `nextAction`, `live.creditsRemaining`, active jobs and recent failures. `deep` verifies every generation control still exists. No credits. |
| `flow_inspect_account` | — | Live options: `models.{image,video}[].id`, `aspectRatiosByMedia`, `outputCountsByMedia`, `durationsByMedia`, `videoResolutions`, `videoModes`, `creditEstimateByMedia` (cost at the current popover settings), `availableUpscales` (from the newest video in the project). |

## Generation

| Tool | Arguments | Notes |
|---|---|---|
| 💳 `flow_generate_video` | `prompt`, `model` (id or `ui-default`), `aspectRatio` (`16:9`/`9:16`/`ui-default`), `durationSeconds?`, `outputs` 1–4, `referenceFiles[]` (absolute), `ingredients[]` (project asset names, e.g. a character), `videoMode` (`ingredients`/`frames`), `startFrame?`/`endFrame?` (absolute image path or project image name; implies `frames`), `startFrameFromJob?` (continue from an earlier video job's last frame, same project), `resolution?` (`360p`/`720p`), `upscale` (`none`/`1080p`/`highest_available`), `outputDirectory` (absolute), `fileName?` (stem), `download` (default true), `flowProject?` (dashboard name or project URL), `timeoutSeconds` (default 600) | Returns the job after a short wait. `creditEstimate` is the cost Flow displayed (measured costs per model: SKILL.md → Choosing a model by cost); `creditsBefore`/`creditsAfter`/`creditsSpent` are the measured balance. Frames mode has no ingredients. A refused inline upscale leaves `upscaleError` and delivers the original. |
| 💳 `flow_generate_image` | same without `durationSeconds`/`upscale`/frames (keeps `ingredients`); ratios `16:9`, `4:3`, `1:1`, `3:4`, `9:16` | Image models: `nano-banana-2-1` (0 credits measured), `nano-banana-pro`, `nano-banana-2-lite` (not measured). |
| 💳 `flow_extend_video` | `jobId` (a finished `flow_generate_video` job, or an earlier extend job for one more segment), `prompt` (what happens next), `outputDirectory?` (defaults to the source job's), `fileName?`, `download` (default true), `timeoutSeconds`, `maxCredits?`, `dryRun?` | One segment of Flow's Extend in the clip editor; returns a job with `kind: "extend"`, `extendOf`, `flowMediaId`, `sourceDurationSeconds`. The result is a new History version of the same Flow clip, downloaded via the editor's Download media → Original size. Omni 1.2 360p: +4 s for 4 credits. |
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
| `flow_download_scene` | `sceneName`, `flowProject?` (name or URL), `outputDirectory`, `fileName?`, `timeoutSeconds` | The scene rendered by Flow as one MP4. No credits. |
| 💳 `flow_grid_architect` | `themePrompt`, `engine?` (`Nano Banana 2`/`Nano Banana Pro`), `ratio?`, `visualLogic?` (`Ultra Realistic`, `Cinematic Movie`, `Film Noir`, `Anime / Manga`, `Style from References`), `shotCount?` (4 or 9), `referenceFiles[]?`, `outputDirectory?`, `fileName?`, `timeoutSeconds` | Consistent shot grid; `downloadedFile` when `outputDirectory` is set. Useful as storyboard or reference frames before video. |
| `flow_list_tools` | — | My Tools, Community and Templates. |
| `flow_discover_ui` | `section` (`main`, `project`, `characters`, `newCharacter`, `scenes`, `tools`, `createTool`, `gridArchitect`) | Diagnostics when a tool reports `ui_changed`. |
