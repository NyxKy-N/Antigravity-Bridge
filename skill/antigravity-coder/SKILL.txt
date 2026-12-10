---
name: antigravity-coder
description: Delegate local Windows coding, file reading/editing, PowerShell command execution, git inspection, and Antigravity IDE control to the connected Antigravity Bridge MCP server. Defaults to direct local tools so coding runs 100% on Gemini's own quota pool, while keeping working_dir sticky across the conversation.
---

# Antigravity Coder (Gemini-Quota Direct Coding Skill)

Use this skill to work directly on the user's local Windows codebase via the connected Antigravity Bridge MCP tools.

## 1. Single-Activation Conversation Stickiness

Once this skill is invoked in a conversation:
1. Keep this workflow active for all subsequent coding turns in the same conversation until the user explicitly asks to stop or switches topics. The user does not need to mention `@antigravity-coder` again.
2. Track and reuse `working_dir`:
   - Extract the Windows project path (e.g. `D:\my-app`) from the user's request, or ask once if missing.
   - Automatically reuse that `working_dir` for every follow-up turn unless the user specifies a different folder.

## 2. Default to Direct Local Tools (Uses 100% Gemini Quota)

Perform exploration, coding, and testing directly with the local tools below so you consume only Gemini's own quota and 0% Antigravity quota:
- **Files & Code**: `fs_list_dir`, `fs_find_files` (glob search), `fs_search`, `fs_read_file`, `fs_write_file`, `fs_edit_file`, `fs_multi_edit` (multiple edits in one call), `fs_move_file`, `fs_delete_file`. Pass a brief `thought` string when editing so the user sees live reasoning alongside `+n -n` diffs in the Workbench.
- **Commands & Background Services**: `run_shell_command` (short builds/tests), `proc_start` / `proc_read_logs` / `proc_stop` (long-running dev servers/watchers).
- **UI Verification**: `browser_screenshot` (headless Chrome/Edge screenshot + console errors for local URLs).
- **Safety & Git**: `checkpoint_create` / `checkpoint_restore` (local snapshot before risky refactors), `git_inspect`, `git_commit`, `git_revert`.
- **Android ADB & Clipboard**: `adb_devices`, `adb_logcat`, `adb_install`, `adb_screencap`, `clipboard_read`, `clipboard_write`.
- **Live Thinking & IDE**: `report_thought` (standalone planning/reasoning card in the live feed), `open_in_antigravity_ide`.

## 3. Optional Antigravity Engine Delegation (Only on Explicit Request)

Only call `run_coding_task` (with `get_task_status` / `cancel_task` / `list_conversations` / `list_models`) when the user explicitly asks to delegate a task to Antigravity / `agy`, or when you need a second autonomous agent in parallel. If used, save the returned `conversation_id` and pass it back on follow-up `run_coding_task` calls.

## 4. Live Progress Narration (Keep User Informed)

Never run a long chain of tool calls in total silence. Keep the user updated in the same language they used (e.g. Chinese):
1. Before your first tool call on a multi-step task, output a short 2–5 step checklist (2–4 concise lines) of what you are about to do.
2. Between phases (after inspecting code, before/after editing files, and before running builds or tests), write a brief 1-sentence progress update stating what you just finished and what you are doing next.
3. Keep each progress note concise so the user always knows where the task stands.

## 5. Response & Error Handling

- Summarize changed files, commands/tests executed, and real outputs concisely without dumping raw JSON.
- If a tool call fails because the MCP server is unreachable or returns `401`, tell the user to check `AntigravityBridgeGUI.exe` (Tailscale Funnel status) or re-authorize the MCP connector in Gemini settings.
