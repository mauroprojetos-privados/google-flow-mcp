# Changelog

All notable changes to Google Flow MCP are documented here.

## [0.4.0] - 2026-11-24

Ideas from [gflow-cli](https://github.com/ffroliva/gflow-cli) (MIT), rewritten for this server; no code copied.

### Added

- `flow_extend_video`: Flow's own Extend from the clip editor (timeline + → Extend), one segment per call; chain segments by passing the previous extend job. The result is read from the clip's History (Flow keeps it as a new version of the same clip, not a gallery item) and downloaded through the editor's Download media → Original size. Refuses before submitting when Flow shows Extend disabled (`extend_unavailable`). Measured live 2026-11-24 on Omni 1.2 Flash 360p: 4 s → 8 s for 4 credits, continuous across the join
- `dryRun` on `flow_generate_video`, `flow_generate_image` and `flow_extend_video`: applies the settings and returns Flow's quote and the balance without submitting (no job, no credits)
- `maxCredits` on the same tools: refuses with `credit_limit_exceeded` before the Generate click when the quote is above the cap or missing
- Every error reports `Charged: yes|no|maybe`, `Next action` (`retry`, `fix_request`, `reconnect`, `poll_job`, `download_again`, `wait_and_retry`, `update_mcp`, `report`) and the job ID; failed jobs store `charged` and `nextAction`. A failure before the Generate click is always `charged: no`

### Changed

- The skill uses Omni 1.2 Flash for cheap tests: Flow labels Omni 1.1 Flash, Veo 3.1 Fast and Veo 3.1 Quality "Leaving Dec 5" (their IDs now end in `-leaving-dec-5`)
- A job that completes after a failed attempt drops the old `charged`/`nextAction`

## [0.3.0] - 2026-11-03

### Added

- `flow_health`: one call tells an agent whether the MCP can work (`ok`, `needs_login`, `access_unavailable`, `no_account`, `browser_missing`, `ui_changed`, `error`) and the exact next action; `live` confirms the saved login and reads the credit balance, `deep` verifies every control the generation tools use
- `ingredients` on video and image generation: project characters and media by name (consistent characters across clips)
- Video `videoMode: "frames"` with `startFrame`/`endFrame` (local image or project image name) and `resolution` (e.g. 360p drafts)
- `flow_download_scene`: a scene rendered by Flow as one MP4
- `startFrameFromJob` on video generation: continue exactly from the last frame of an earlier clip (extracted in the browser, no local ffmpeg), in the same project
- Measured credit use: `creditsBefore`/`creditsAfter`/`creditsSpent` on jobs, `upscaleCreditsSpent`, and `creditsSpent` on Grid Architect and character results
- `flow_create_character`, `flow_list_characters`, `flow_create_scene`, `flow_grid_architect`, `flow_list_tools` and `flow_discover_ui`
- Cross-process file locks around managed-browser launch and `accounts.json` writes, so several MCP processes sharing one data directory cannot launch two browsers on one profile or overwrite each other's account changes

### Security

- The login bridge only accepts a session while a connection is armed, discards sessions pushed before the request, and drops both sessions when two arrive for one connection

### Changed

- Google Flow moved to `https://flow.google.com/` and was rebuilt with Angular Material. The MCP now recognizes the new domain (and the legacy `labs.google` URL), project URLs (`/project/<id>`), Material icons, and the dashboard's **New project** control, so account connection no longer mistakes the signed-in dashboard for the public landing page
- Generations use Flow's standard generator instead of Agent mode: media type, model family, aspect ratio, video duration and output count are applied structurally in the settings popover, unsupported values fail with `unsupported_option` before submission, and the popover's credit cost line is recorded as `creditEstimate`
- `flow_inspect_account` reports per-media models, ratios, output counts, video durations, video resolutions, video modes (Frames/Ingredients) and credit estimates from the live popover
- Generated assets are tracked as gallery tiles using Flow's `data-media-id` and its stable `/asb/<token>` media identity; videos are downloaded from the playable variant a hovered tile mounts, so a poster JPEG is never saved as a video
- `flow_create_character` follows Flow's New character page: generates the portrait, applies the name in the character editor and saves it with Done (`status: "created"`, `characterId`); `flow_list_characters` reads the project's Characters view
- `flow_create_scene` now assembles generated videos (`videoJobIds`) into a new scene timeline and can rename it; Flow no longer has a scene form
- `flow_grid_architect` drives the Grid Architect tool (Templates, reusing an existing remix), waits for the run to finish and can save the grid image (`outputDirectory`); shot counts are 4 or 9
- `flow_list_tools` lists My Tools, Community and Templates with author and source
- `flowProject` also accepts a Flow project URL, so a new clip can join an earlier job's project
- Agent skill `.claude/skills/flow-video-generation` and `ROADMAP.md` with the live validation status

### Fixed

- Videos keep a durable identity: Flow re-issues its `/asb/` media tokens over time, so finished video jobs also record the content id their playable URL redirects to (`video-id`), and older clips are found again by it (Videos view) instead of failing with `generated_asset_not_found`
- A Flow generation failure reports Flow's own message (e.g. "experiencing high demand… you will be refunded") with whether to retry later
- The account panel opened to read credits is always closed (it has no backdrop and could block the next click); a video request without frames resets Flow's video mode to Ingredients instead of inheriting Frames
- Upscales are tracked as Flow's asynchronous server jobs: a job whose upscaled file has not arrived stays `upscaling` (instead of `processing` waiting for a new tile), and `flow_job_status` asks Flow for the finished file again at most every 5 minutes
- The saved login persists like a normal browser profile: a single signed-out reading is retried on a fresh load, and an account that has connected before keeps the default and is re-verified on its next use (`sessionRecheckPending` in `flow_list_accounts`) instead of demanding a new extension connection; only a confirmed signed-out session returns `login_required`
- Reference files are attached through Flow's asset picker (Upload media → select the upload → Add to prompt) and confirmed as ingredient chips; `flow_create_character` builds the character from one uploaded photo and stores the description as Character info; `flow_grid_architect` attaches global references
- A gallery tile still rendering (progress percentage) is never taken as the job's output, and the media baseline waits for the project gallery to load, so existing tiles cannot be mistaken for new output
- A requested inline upscale the clip does not offer delivers the original clip and records `upscaleError` instead of failing the job; asset menus are always closed afterwards
- `flow_inspect_account` reads upscale options from the newest video (Flow lists newest first)
- The server shuts down when its MCP client disconnects (stdin end or transport close) instead of keeping the bridge port, managed Chromium and session file alive; a hung browser cannot block exit for more than 10 seconds
- Managed Chromium is closed with `Browser.close` and given time to exit instead of being killed, so Google session cookies are flushed and the next launch stays signed in
- Headless Chromium gets a desktop viewport; at its ~800x500 default Flow switches to a compact layout without download submenus or hover video playback
- Video resolution labels are compared with the clip's short side, so 9:16 clips correctly offer 1080p as an upscale
- A refused option (`unsupported_option`) no longer marks a finished job as failed or leaves it stuck in `upscaling`, and a later successful retry clears the previous error
- Freshly opened project galleries are given time to load before a job's tracked asset is resolved
- The dashboard is no longer treated as empty while its project grid is still loading, which created an extra project

## [0.2.3] - 2026-07-19

### Fixed

- Every generation now persists Flow Agent's language-independent `AUTO_APPROVE` setting inside the isolated managed Chromium profile
- The MCP saves the preference, reopens Agent settings, and verifies that **Never ask before generating** actually persisted before submission
- If Flow still exposes an approval card, the MCP selects the final persistent **Approve and don't ask again** action instead of the one-time approval
- Individual asset `/edit/...` URLs are canonicalized back to their project workspace before generation so Agent settings are always reachable
- Agents are explicitly prohibited from handling Flow approval UI or asking users to interact with the hidden managed browser

## [0.2.2] - 2026-07-19

### Fixed

- Video readiness now verifies the exact generated media URL instead of requiring hidden Flow `<video>` elements to preload metadata
- Initial generation waits are bounded to 20 seconds; queued work returns a persistent `processing` job so later account operations are not blocked indefinitely
- Status polling finalizes downloads already authorized by the original generation request
- Original media downloads use the tracked asset URL directly, eliminating gallery visibility, ordering, localization, and context-menu failure modes
- Multiple MCP processes now reuse a shared per-account Chromium CDP session and coordinate account operations across Antigravity chats
- `flow_begin_account_connection` refuses unnecessary onboarding when a verified default account already exists
- Failed new account connections remove their temporary account record instead of accumulating misleading entries

### Agent contract

- A `processing` generation must be polled with the same job ID and must never be resubmitted merely because Flow queued it
- `flow_list_accounts` exposes explicit `readyForGeneration` and `connectionRequired` booleans

## [0.2.1] - 2026-07-19

### Fixed

- Replaced positional “last gallery item” downloads with exact per-job asset identity tracking
- Generation now snapshots pre-existing media, records only newly created asset identities, and carries them through status, upscale, and download operations
- Multi-output jobs wait for the requested number of new, ready assets instead of accepting the first count increase
- Missing or ambiguous asset identities fail closed instead of downloading an unrelated older asset
- Added regression tests for reordered galleries, durable URL matching, and ambiguous identity rejection

## [0.2.0] - 2026-07-19

### Added

- Supported `npm run setup:antigravity` installer using Antigravity's official global stdio MCP config structure
- Hard installer contract in `AGENTS.md` and a complete numbered first-run guide in `INSTALL.md`
- `flow_help` for natural-language capability explanations and concrete request examples
- `flow_begin_account_connection`, which returns extension instructions immediately and forces the agent to stop for user action
- `flow_complete_account_connection`, which runs only after the extension session has been sent
- Bridge arming so the extension targets the MCP instance that requested account connection when multiple local clients are running
- Clean-install tests for config preservation, absolute stdio paths, scratch-directory refusal, and untouched browser configuration

### Changed

- Removed the blocking `flow_connect_account` tool to prevent agents from hiding a required extension click inside a five-minute tool call
- Flow Login Bridge now tells the user to return to the agent after the session is sent, before the temporary account chooser step
- Installer validation refuses modified tracked source and disposable Antigravity scratch clones
- Installer runs `npm ci`, all 25 tests, package dry-run validation, and normal system-browser detection before changing MCP config

### Installer rules

- No source patches during installation
- No `npx playwright install chromium`
- No generated MCP schema files
- No speculative browser flags or remote-debugging setup
- No replacement of unrelated MCP config entries

## [0.1.1] - 2026-07-19

### Fixed

- Added MCP initialization instructions that require agents to use `flow_*` tools exclusively and prohibit generic browser/computer-use fallback on the Flow website
- Distinguished an authenticated Google identity from an available Flow generation workspace
- Detects the public/marketing Flow page structurally and fails with `flow_access_unavailable` before searching, scrolling, or configuring generation controls
- Tracks `unverified`, `connected`, `needs_reconnect`, and `access_unavailable` account states
- Makes the most recently verified connection the default and prevents stale or unverified profiles from starting generation
- Allows account IDs to be omitted so agents use the verified default instead of guessing
- Added explicit agent next-action guidance to account and capability responses
- Added regression coverage for landing-page classification, verified defaults, unavailable accounts, MCP server instructions, and generation tool schemas
- Documented a stable Antigravity installation path so MCP entrypoints are not lost when its scratch directory is cleaned

## [0.1.0] - 2026-07-19

### Added

- Local stdio MCP server with nine Flow tools
- Flow Login Bridge extension for reusing existing Chromium Google accounts
- Isolated persistent sessions and queues for multiple accounts
- Live, language-independent model, ratio, output-count, duration, and asset-option discovery
- Normalized IDs for Omni Flash, Veo, and Nano Banana model families
- Credit-confirmation gates for generation and upscaling
- Persistent generation jobs with status polling
- Structural detection of preview, original, available upscale, and unavailable/upgrade-only choices
- Browser download capture with `.flow.json` manifests, SHA-256, and optional FFprobe metadata
- Codex, Antigravity, generic MCP, and Remotion documentation
- Windows/Linux CI across Node.js 20 and 24

### Live validation

- Existing-account connection from normal Chromium
- Spanish-language Flow capability discovery
- Real Omni Flash 16:9 video generation
- Persistent queue polling and original-resolution video download
- H.264, duration, and resolution validation through FFprobe

### Known limitations

- Google Flow UI automation can require selector updates when the website changes
- Browser extension installation currently uses developer-mode “Load unpacked” setup
- Live image, reference-file, upscale-download, macOS/Linux browser, and multi-account concurrency paths need broader opt-in validation

[0.1.0]: https://github.com/retrolyze52/google-flow-mcp/releases/tag/v0.1.0
[0.1.1]: https://github.com/retrolyze52/google-flow-mcp/releases/tag/v0.1.1
[0.2.0]: https://github.com/retrolyze52/google-flow-mcp/releases/tag/v0.2.0
[0.2.1]: https://github.com/retrolyze52/google-flow-mcp/releases/tag/v0.2.1
[0.2.2]: https://github.com/retrolyze52/google-flow-mcp/releases/tag/v0.2.2
[0.2.3]: https://github.com/retrolyze52/google-flow-mcp/releases/tag/v0.2.3
