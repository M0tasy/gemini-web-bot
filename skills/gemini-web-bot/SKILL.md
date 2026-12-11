---
name: gemini-web-bot
description: Delegate heavy reasoning, blind code reviews, architecture design, multimodal image/PDF analysis, and large repo reading to your signed-in Gemini Web (gemini.google.com) session via the `gemini-web-bot` MCP server (0 primary-agent tokens burned while waiting). Supports semantic model tiers (`@coding`, `@deep`, `@fast`, `@auto`), silent file uploads, `git_diff_cwd` packing, and 2-3 tab async concurrency.
---

# gemini-web-bot

Use the `gemini-web-bot` MCP tools to offload heavy advisory and multimodal tasks to your local signed-in Gemini Web Chrome session (`127.0.0.1:9222`), while keeping local file edits, shell execution, and test verification in your primary coding agent.

## 1. Division of Labor
- **Send to Gemini Web**: architecture & RFC design, blind second-opinion code review (`git_diff_cwd`), multimodal image/chart/PDF reading (`attach_files`), large multi-file or directory analysis (`context_files` / `context_dirs`), and math/algorithm derivations.
- **Keep in Primary Agent**: editing repository files, running shell commands/tests, and final verification.

## 2. Model Selection (Semantic Tiers)
Pass `model` using future-proof semantic tier aliases (immune to Google renaming model codenames):
- `@coding` — coding, architecture, complex debugging, code review
- `@deep` — deep analysis, image/PDF papers, long-context synthesis, math derivations
- `@fast` or `@auto` — everyday fast help, quick summaries

Call `list_gemini_web_models` to inspect the live account menu and `tierMap`. Pass a literal model name only when the user explicitly requests one.

## 3. Smart Context & Multimodal Feeding
- **Git diff review**: pass `git_diff_cwd` (absolute repo path) with optional `git_diff_base` / `git_diff_staged`.
- **Images, PDFs & documents**: pass `attach_files` (absolute paths, `<= 20 MiB` each, up to 10 files).
- **Source files & directories**: pass `context_files` or `context_dirs`. Combined text `<= 30 KiB` is inlined; `> 30 KiB` (up to `2 MiB`) is automatically bundled into a temporary `.md` attachment and cleaned up after dispatch.
- **Missing-context loop (`NEED_FILES`)**: For complex cross-file questions, instruct Gemini to list `NEED_FILES: ["path/a", ...]` if critical files are missing. When returned, follow up in the same `tab_id` (`new_chat: false`) with those files in `context_files`.

## 4. Sync vs. Async Parallel Dispatch (2–3 Tab Pool)
- **Single blocking task**: call `ask_gemini_web` directly.
- **Parallel / non-blocking tasks**: call `submit_gemini_web_task` (returns `{ taskId, tabId }` in ~3–6s) and later collect the result with `poll_gemini_web_task` (`wait_sec: 0` for instant status check, or `30–120` to long-poll).

## 5. Human-in-the-Loop & Safety Red Lines
- Never pass `.env`, private keys, tokens, passwords, or credentials in prompts, `context_files`, or `attach_files`.
- If `gemini_web_status` shows `cdpReachable: false`, call `start_gemini_web_chrome`.
- If a call returns `needs_login`, `authState: "guest"`, or `captcha` (`needs_human`), stop immediately and ask the user to sign in or solve verification manually in the debug Chrome window.
- If a call returns `rate_limited`, `model_disabled`, or `cooldown`, stop retrying and report clearly.
