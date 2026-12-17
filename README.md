<div align="center">

<img src="https://raw.githubusercontent.com/salsabila2507/ineedcodes/main/assets/logo.svg" alt="ineed" width="480">

**Your terminal, now autonomous.**

You say what you want. ineed reads the files, writes the code, runs the commands, checks the output, and fixes what breaks.

[![npm](https://img.shields.io/npm/v/ineedcodes.svg)](https://www.npmjs.com/package/ineedcodes)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node](https://img.shields.io/node/v/ineedcodes.svg)](https://nodejs.org)
[![stars](https://img.shields.io/github/stars/salsabila2507/ineedcodes?style=social)](https://github.com/salsabila2507/ineedcodes)

</div>

## Install

```bash
npm install -g ineedcodes
```

Works on Linux, macOS, and Windows (PowerShell and cmd). Needs Node.js 20 or newer.

Optional memory on Windows uses `icm.exe` on `PATH`. For a Node-based ICM install, set `INEED_ICM_PATH` to its absolute JavaScript entry point. Batch launchers are not used.

Ineed labels new memory entries by route and includes only matching entries in provider requests. Untagged older entries stay in ICM but are not automatically recalled into chat.

## First open

Bring your own key (BYOK). The first run offers a short provider menu; it never silently defaults to a locked gateway.

```
$ ineed

Welcome! Let's connect you to an AI provider. You only do this once.
Bring your own key. Any OpenAI-compatible API works: OpenAI, OpenRouter, Groq, Ollama, LM Studio, vLLM, and more.

1. Pick a provider (type a number, or paste any OpenAI-compatible base URL):
   1) OpenAI          https://api.openai.com/v1
   2) OpenRouter      https://openrouter.ai/api/v1
   3) Groq            https://api.groq.com/openai/v1
   4) Ollama (local)  http://localhost:11434/v1
   5) Other           (paste a base URL)
   Choice (Enter = 1, OpenAI): 1
2. API key (input hidden): ********
   Connected. 41 models available.
3. Model id (Enter = gpt-4o-mini):
   Works. Replied: OK
   Saved to ~/.ineedcodes/config.json. You will not be asked again.
```

Pick a normal provider, paste your key, choose a model. Done once, never asked again.

For scripts, CI, or a one-off run with no interactive setup:

```bash
INEED_BASE_URL=https://api.openai.com/v1 INEED_API_KEY=sk-... INEED_MODEL=gpt-4o-mini ineed "fix the tests"
```

## Providers

Save as many OpenAI-compatible providers as you want and switch between them instantly:

```bash
ineed provider                     # list saved providers, active one marked with *
ineed provider add local           # guided setup for a new provider (tests it, saves it)
ineed provider use openai          # switch provider
ineed provider remove local        # drop one
```

Inside a session: `/provider` lists them, `/provider <name>` switches, `/provider add` sets one up, `/provider remove <name>` drops it. To only point the current provider at another endpoint: `/config baseurl http://localhost:11434/v1`.

### Gateways that list several upstreams

Some gateways answer `/models` with `upstream/model` pairs, one namespace per
company behind them. Set `modelAlias` on that provider and the whole list is
shown as `yourprefix/model` instead, so you pick one flat list; the real id is
put back on the wire when the request goes out, and a model that two upstreams
both offer appears once.

```json
"providers": {
  "gateway": {
    "baseUrl": "https://gateway.example/v1",
    "apiKey": "sk-...",
    "model": "mine/glm-5.3-flash",
    "modelAlias": "mine"
  }
}
```

Off by default: without an alias the list is exactly what the provider sends.
The setup wizard supplies an alias for the recognized built-in gateway URL;
it does not infer aliases for other URLs. First-run setup does not default to
that gateway; bring your own provider and key. See [Settings](#settings) for
process-only overrides.

## Use

```bash
ineed                          # session
ineed "fix the build errors"   # one-shot task
```

Then just talk.

```
ineed › fix the failing tests and tell me what was wrong
ineed › build me a telegram bot that echoes messages, test it, then commit
ineed › explain this repository like I am a beginner
```

The agent decides what it needs: list files, read code, search, edit, run shell commands, verify the result, and report back with evidence.

## Use another agent, no API key (ACP)

ineed can drive other coding agents through the [Agent Client Protocol](https://agentclientprotocol.com). The agent keeps its own sign-in and its own models, so you use a plan you already have, or a free one, and ineed needs no API key for this.

```bash
ineed acp                                  # which agents this computer has
ineed acp opencode "fix the failing tests" # one task
ineed acp antigravity                      # a chat that stays in one session
```

| Agent | Install | Sign in once |
| --- | --- | --- |
| `antigravity` (Google, free with a Google account) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` (Windows: `irm https://antigravity.google/cli/install.ps1 \| iex`) | `agy acp --login`, or pick the sign-in ineed offers |
| `opencode` (has free models) | `npm install -g opencode-ai` | none for free models; `opencode auth login` for others |
| `mistral` (Mistral Vibe, free tier) | `uv tool install mistral-vibe` | sign in through Mistral AI Studio when ineed asks |
| `claude` (your Claude plan) | `npm install -g @agentclientprotocol/claude-agent-acp` | `claude`, then `/login` |
| `codex` (your ChatGPT plan) | `npm install -g @agentclientprotocol/codex-acp` | `codex login` |
| `qwen` | `npm install -g @qwen-code/qwen-code` | `qwen` |
| `goose` | see goose-docs.ai | `goose configure` |

`ineed acp` scans this computer for all of them, showing a check for the ones it found, and it checks the folders the installers use as well as PATH. If the one you asked for is missing, ineed shows the exact install command and offers to run it.

When the agent asks before changing a file or running a command, ineed asks you: `y` for once, `a` for always, anything else is no. With both permissions set to "always allowed" in `/config` it answers yes on its own. When nobody can answer (piped input), it says no. If the agent says you are not signed in, ineed lists its sign-in options and runs the one you pick.

**Models from agents in a normal session.** `/model` can list models like `oc:free`. Picking one runs the turn inside that agent. Changing API profile, base URL, or ACP route starts a fresh conversation; the old transcript stays on disk. `/resume` only sends saved context back to its recorded route. Older transcripts without a route stay local. If an agent fails, ineed does not forward your task to another one.

**Antigravity: only while you drive.** Use `ineed acp agy` directly in a terminal. The normal session neither probes its model catalog nor opens it from a saved model. Google allows `agy acp` only in a chat a person drives directly. Accounts used through automation have been suspended. Do not use it from scripts.

## From Telegram or an app

Each running command has its own in-memory queue and runs one task at a time. Two processes do **not** share a queue or lock a folder. Use separate working folders if you run `serve` and `telegram` at the same time.

```bash
ineed telegram --token <bot-token>     # chat with it from Telegram
ineed serve --token <secret>          # a local HTTP API for an app
```

**Telegram.** Create a bot with @BotFather, then send it a message. Every chat is refused until you allow it: the bot replies with the chat id it saw, and you add it with `--chats 1234567` (or `telegramChats` in the config). `/status` shows what it is doing; anything else is a task.

**HTTP.** `ineed serve` listens on `127.0.0.1` (default port `7777`). With `--token`, send `Authorization: Bearer <token>` on every call, including `/health`. Without a token, use a local client without a browser Origin and send POST bodies as `application/json`.

| Request | Response |
|---|---|
| `POST /task` with `{"text":"say hello"}` | `202 {"ok":true,"id":"<id>","accepted":"say hello"}`. `text` must be a nonblank string; the entire UTF-8 JSON body may be at most 100,000 bytes. `accepted` previews the first 120 Unicode code points after trimming. The ID is opaque; acceptance is not completion. |
| `GET /health` | `200 {"ok":true,"version":1,"busy":false,"queued":0}`. `queued` excludes the running task. |
| `GET /events?task=<id>` | `200 text/event-stream` for an accepted task, even while queued. Replays retained events, sends live events, then closes immediately after `done` or `error`. Unknown or evicted ID: `404` JSON, not a stream. |
| `GET /events` | `200 text/event-stream` for **new** events across all tasks in this host. Stays open across task completions. |

The first SSE frame is `ready`; its JSON `data` has `busy`, `queued`, `cwd`, `model` and `task` (ID or `null` for the global feed). Task frames have `type` and `task`. `started`, `text`, and `note` carry `text`; `tool` carries `name`. `done` carries `text`, `changed` (paths), and `aborted`; `error` carries `text`, `changed`, and `partial:true`. A task cancelled in the queue sends `done` with `aborted:true` without `started`. SSE comments (`: ping`) are keepalives, not task events.

Replay is not an archive: all pending tasks and the last 32 completed tasks are addressable. Each keeps a rolling tail of about 256 KiB of JSON events, always retaining the latest event even if larger. Restart clears history; old IDs do not refer to new tasks.

Errors use `{"ok":false,"error":"..."}`: `400` invalid JSON or `text`, `401` unauthorized call, `404` unknown route or task, `413` oversized body, `421` wrong Host, `503` host shutting down (no new ID).

Both use the saved provider, model and permissions. There is no approval prompt on a remote host: an edit, shell command or tool that requires approval is **denied** under `ask`. Set `allow` only for operations you intend to permit unattended. Keep remote control to chats and networks you trust.

## Session shortcuts

| command | what it does |
|---|---|
| `/model` | pick a model from your provider |
| `/provider` | list, switch, add or remove API providers |
| `/plan` | read-only mode, the agent suggests but changes nothing |
| `/build` | default mode, the agent makes real changes |
| `/reason` | toggle reasoning effort low/high |
| `/perm` | permission modes: `/perm auto`, `/perm safe` |
| `/memory` | durable memory status, `/memory on\|off` |
| `/mcp` | list MCP servers and their tools |
| `/setup` | reconfigure the active provider (keeps the others) |
| `/menu` | everything you can do in one list, picked with the arrow keys (or just type `menu`) |
| `/config` | settings menu in plain language: permissions, work mode, answer length, memory, natural wording, thinking effort, theme, model, model list filter (also `pengaturan`) |
| `/config models <ending>` | show only models whose name ends with `<ending>` (comma-separate several, `off` shows all again) |
| `/status` | what is active right now: model, provider, permissions, token use |
| `/depth` | answer length: `/depth short\|normal\|deep` |
| `/humanizer` | natural wording pass for html/md copy, on or off |
| `/theme` | color theme |
| `/init` | scan this folder and write an AGENTS.md notes file |
| `/clear` | forget this conversation (asks before deleting the saved copy) |
| `/exit` | quit |

Shortcuts are optional. Normal language always works, and common commands work
without the slash: `help`, `status`, `provider`, `model`, `perm auto`, `cls` (clear screen), `keluar` / `q` (exit).

## Safety, in plain words

- Built-in file tools are limited to the project folder. They refuse paths such as `.env`, SSH keys and `.git/` internals. They do not detect every secret in ordinary source files, logs or pasted text.
- **The shell is not a sandbox.** Shell commands, background processes and external tools run with your OS account's access. A working directory is just a starting directory; programs can access other files, the network and inherited environment variables. Tool output can be sent to your model provider. Some destructive command patterns are refused; this is not OS-level isolation.
- For untrusted projects or unattended jobs, use a disposable container or VM with just the project mounted, a minimal environment and restricted network access. Do not mount your home directory or forward unrelated credentials.
- Edits and shell commands ask first: `[y] once (Enter)`, `[a] this session`, `[s] always (save)`, `[n] no`. Pressing Enter approves once by default.
- One-shot runs (`ineed "task"`) without a terminal run unattended, and they say so before starting.

## When something goes wrong

| what you see | what it means | what to do |
|---|---|---|
| `Could not reach ...` | the API address or network failed | check the base URL, usually ending in `/v1` |
| `API key rejected` | the key is wrong or not allowed there | `ineed provider add <name>` with a new key |
| `this key is out of credit` | the provider quota is used up | top up, or switch provider with `ineed provider` |
| `this model does not exist at that provider` | the saved model is gone | `ineed provider` re-pulls the live list and picks a working one |
| `Out of steps` | the task needed more steps than the budget | say `continue`; raise the budget with `maxSteps` in the config or `INEED_MAX_STEPS=150` |
| `Stopped.` with a file list | you interrupted it | the files it already wrote are listed; re-run to continue |

## Point it at a local server

Any OpenAI-compatible server works, including one on your own machine:

```bash
ineed provider add local
# base URL: http://localhost:20128/v1   (or 11434 for Ollama, 1234 for LM Studio)
# model id: pick from the list, or type one
```

ineed tolerates servers that answer with a stream even when streaming was not
requested, or a JSON body with stream trailers attached.

## Settings

`/config` (also `pengaturan`) saves the 11 common choices: three permissions,
work mode, answer length, memory, natural wording, thinking effort, theme, model,
and model-list filter. `/status` reports the current session; it is not an editor.
For a direct change, use `/config <setting> <value>`:

| setting | value |
|---|---|
| `model`, `mode`, `reasoning` | model ID, `build`/`plan`, `low`/`high`, respectively |
| `depth`, `theme` | `short`/`normal`/`deep`; theme name from `/theme` |
| `memory`, `humanizer` | `on`/`off` |
| `edit`, `shell`, `net` | `ask`/`allow` |
| `models` (or `modelsuffix`) | comma-separated endings for the **picker**, not worker models; `off` clears |
| `baseurl` (or `url`) | active provider's HTTP(S) endpoint |
| `searchurl` | search template containing `{query}`; `off` clears |

`/config model`, `/config models`, and `/config searchurl` without a value
show the current value without writing. `/model` opens the picker; `/model <id>`
sets an ID directly. `/plan` and `/build` save the mode. For credentials use
`/provider add`; the menu only reports whether a key is set, never the value.

Settings without a menu or setter (for example `maxSteps`, `maxWorkers`,
`parallelReads`, `models`, and `stream`) go in `~/.ineedcodes/config.json`
(`INEED_CONFIG_DIR` changes the directory). Edit with the session closed and
restart. `providers` holds named profiles; `baseUrl`, `apiKey`, `model` and
`modelAlias` at the top level mirror the active profile and override its entries
on load. If editing an active profile by hand, keep the mirror in sync.

| key | default | what it does |
|---|---|---|
| `provider` | `default` | which saved provider is active |
| `model` | from setup | model id sent to the provider |
| `maxSteps` | `100` | how many model rounds one task may take (5-200) |
| `tokenBudget` | `0` (off) | stop new requests once provider-reported tokens reach this task total (lead, workers and wording passes); not a hard cost cap: in-flight replies can overshoot and providers may omit usage |
| `maxWorkers` | `4` | read-only sub-agents that may run at the same time (max 8) |
| `parallelReads` | `6` | read-only tool calls that may run at the same time (max 8) |
| `permEdit` | `ask` | `ask` before editing files, `allow` to stop asking |
| `permShell` | `ask` | approval for shell commands, mutating background-process tools and MCP calls |
| `permNet` | `allow` | approval for `fetch_url` and `web_search` when a prompt is available; not MCP or a network sandbox |
| `humanize` | `true` | run the copy pass on written html/md, leaving code blocks alone (adds a model call per file) |
| `memory` | `true` | remember durable facts between sessions |
| `mcp` | `true` | load configured MCP servers and their tools |
| `reasoning` | `low` | `high` thinks longer, costs more |
| `explain` | `normal` | `short`, `normal`, `deep` answer length |
| `mode` | `build` | `plan` is read-only |
| `models` | `{}` | per-role model ids for sub-agents, e.g. `{"research": "gpt-4o-mini"}` |
| `searchUrl` | none | search endpoint template with `{query}` for `web_search` |
| `netLocal` | `false` | allow `fetch_url` and searches to access local/private addresses |
| `stream` | `false` | request streaming chat responses |
| `mouse` | `true` | capture the mouse in the full-screen UI; `/mouse` toggles |
| `modelSuffix` | empty | comma-separated model-list endings; does not change the active model |
| `lastGood` | empty | managed by the session: last model that completed a task, offered for recovery |
| `servePort`, `serveToken` | `7777`, empty | local HTTP listening port and optional token |
| `telegramToken`, `telegramChats` | empty | bot token and comma-separated allowed chat IDs; empty list allows no chats |
| `tui` | auto | prefer full screen (`true`) or turn it off (`false`); full screen requires both input and output to be terminals, and `NO_COLOR=1` disables it |
| `theme` | `dark` | `light`, `mono`, `nord`, `dracula`, `synthwave` |

`INEED_BASE_URL`, `INEED_API_KEY`, `INEED_MODEL`, `INEED_MAX_STEPS` and
`INEED_TOKEN_BUDGET` override only their matching fields for this process.
Base URL and model are sufficient without a file for a provider that needs no key.
The service tokens have different precedence: `--token`, then the saved service
token, then `INEED_SERVE_TOKEN` or `INEED_TELEGRAM_TOKEN`.

`NO_COLOR=1` suppresses colors, not interactive cursor movement. For a plain session log, pipe input and redirect output, e.g. `printf '/help\n/exit\n' | ineed > session.log` (POSIX shell).

## How it works

```
your words
    |
objective -> recall context -> pick tool -> real action -> observe result
    |                                                          |
    +------------- repeat until verified ----------------------+
    |
report with evidence
```

Not a chatbot that prints code. A loop that does the work, checks the results, and shows you the evidence.

### Tools

| tool | does |
|---|---|
| `list_files` | map the project |
| `read_file` | read code and configs |
| `search_text` | find anything, fast |
| `write_file` | create files |
| `edit_file` | targeted patch, not a rewrite |
| `delete_file` | remove a file |
| `todo` | visible checklist for multi-step work |
| `spawn_agent` | delegate to a focused sub-agent |
| `fetch_url` | read a web page or JSON API |
| `web_search` | search the web (bring your own provider) |
| `git_status` `git_diff` `git_log` `git_add` `git_commit` `git_restore` | git without the ceremony |
| `shell` | build, test, install, git, anything |

### Multi-agent

Big tasks get delegated. The lead agent spawns workers with a role that fits:

| role | can |
|---|---|
| `research` | read and report, nothing else, runs in parallel |
| `review` | inspect code, report findings, runs in parallel |
| `test` | run tests and commands, no source edits |
| `implement` | make the change, verify it |
| `debug` | find the root cause, fix it |

Workers report back with status, summary, evidence, files changed, and commands run. The lead reconciles everything and answers you.

### Skills

Portable `SKILL.md` folders teach ineed new behaviors. Drop one in `.ineedcodes/skills/` (this project), `~/.ineedcodes/skills/` (all projects), or use the built-in `humanizer`.

```
.ineedcodes/skills/my-skill/SKILL.md
---
name: my-skill
description: What it does, shown to the agent.
---
Instructions for the agent go here.
```

Project skills override global ones with the same name. List them with `/skills`.

Global skills without an explicit visibility marker are treated as gated. For a personal global skill you wrote and reviewed, use `gated: false` in its frontmatter to keep it visible. Project skills do not need this marker. A checkout does not automatically load the optional directory.

#### Optional security pack

An optional gated security / pentest skill pack lives in the source repository. It is **not** shipped
in the npm package, **not** auto-installed, and **not** visible to the agent by
default.

```bash
ineed skills-sync     # download the pack into ~/.ineedcodes/skills/
ineed unlock          # set your own keyword that reveals gated skills
```

Mention that keyword in a task (or in `/skills`) to reveal them. Use only on
systems you are authorized to test. Sync refuses empty sources, missing visibility metadata, and existing skill directories before copying. It does not update or delete existing skills. New files are staged privately and published without replacing existing files. If publication fails, rollback removes newly published, unchanged files. This is not a crash-atomic folder update. When supplied, a version-1 `manifest.json` must list every skill file with its SHA-256 digest; this checks completeness, not publisher authenticity. Legacy sources without a manifest lack this check. The developer generator stages gated output outside HOME for inspection only; its inspection-only manifest is rejected by sync.

### Project instructions

`AGENTS.md` or `.ineedcodes/instructions.md` in your repository loads automatically, every session.

### MCP (Model Context Protocol)

Connect any MCP server and its tools appear in the agent automatically. Create `~/.ineedcodes/mcp.json`:

```json
{
  "context7": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] }
}
```

Restart ineed, and every tool from that server is callable. Check what is loaded with `/mcp` inside a session.

### Safety

File-tool restrictions are not a jail for shell commands, processes or external agents. Review the [permission and isolation limits](#safety-in-plain-words) before enabling unattended work.

## Works with any provider

OpenAI, OpenRouter, Groq, Ollama, LM Studio, vLLM, Together, OmniRoute, or anything that speaks the OpenAI format. You bring the key, ineed brings the agent.

## Contributing

Issues and PRs are welcome at [github.com/salsabila2507/ineedcodes](https://github.com/salsabila2507/ineedcodes). Product home: [ineed.codes](https://ineed.codes).

## License

[MIT](LICENSE) - 0xyas
