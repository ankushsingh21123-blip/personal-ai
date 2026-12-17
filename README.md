<img src="app/public/logo.svg" alt="Piplet logo" width="72" height="72">

# Piplet

Run a personal assistant on your computer. Try it with a simple goal like **List my workspace and check for existing routines.** Piplet divides that job between three local workers, shows the result and keeps a history in SQLite. You can try this workflow without a model account.

[First run on Windows](docs/first-local-run.md) · [Setup for other systems](SETUP.md) · [Worker test results](docs/worker-checks.md)

## What happens when you run a goal?

1. Open the Sub-agents panel, enter a goal and select **Run sub-agents**. The form accepts one submission at a time. You can type the next draft while it runs.
2. The default workers inspect files, notes, memory and routines using a fixed list of read-only tools. The local summary counts completed workers. Check individual results before treating a task as successful.
3. Reload the page to see saved runs. A timeout or freeze marks unfinished work as failed. An already running provider call can finish in the background, but its late result cannot overwrite the recorded outcome.

Keep the server on your own machine. The optional browser and desktop features can act on real apps. External providers may receive the material you send them and charge for usage. See [the data guide](PRIVACY.md).

Built by [Ankush Singh](https://github.com/ankushsingh21123-blip), a computer science student at BITS Pilani.

## What it does

- **Computer use** — screen vision + desktop control + browser use:
  observe → decide → act → re-observe, with per-step latency and a replay
  log of every screen action with screenshots.
- **Any API key** — Gemini, Groq, OpenAI, Anthropic, Ollama local, or any
  custom OpenAI-compatible endpoint. Add keys in the Settings page only;
  chat channels refuse keys and show status only. See
  [`docs/API-KEYS.md`](docs/API-KEYS.md) for verified free sources.
- **Phone** — Android control over ADB (per-session, you allow it) and
  phone-as-remote over Telegram/WhatsApp. iOS is honestly messaging-only.
- **Offline-resilient** — durable outbox + multi-device sync; work queues
  visibly and drains when the connection returns.
- **Routines** — scheduled jobs with the same deny-first tools and
  approvals as a chat turn. A routine can never send, post, spend, or
  delete.
- **Customizable by talking to it** — ask the agent to change the app's
  behaviour; it edits code, runs the full test suite, and reports what
  changed. See [`docs/CUSTOMIZE.md`](docs/CUSTOMIZE.md).
- **Private by design** — loopback-only server, token auth, deny-first
  tools, approvals for anything irreversible, no credential/OTP/admin/
  payment automation ever. See [`PRIVACY.md`](PRIVACY.md) and
  [`app/SECURITY.md`](app/SECURITY.md).

## Quick start (laptop)

```bash
git clone --branch piplet-worker-lifecycle https://github.com/ankushsingh21123-blip/personal-ai.git
cd personal-ai
bash setup-app.sh            # Linux/macOS/WSL — or .\setup-app.ps1 on Windows
```

Then open http://127.0.0.1:3100, add a key in **Settings** (or run fully
local with Ollama), and start chatting. Full guide: [`SETUP.md`](SETUP.md).
Verify an install any time with `npm run doctor` in `app/`.

## Docs

- [`STATUS.md`](STATUS.md) — honest build status: what is proven live,
  what is unit-tested only, what still needs a laptop/phone/keys.
- [`SYSTEM-DESIGN.md`](SYSTEM-DESIGN.md) — architecture, data flow, trust
  boundaries, failure modes.
- [`PRIVACY.md`](PRIVACY.md) — plain-English privacy: what stays, what
  leaves, and to where.
- [`docs/API-KEYS.md`](docs/API-KEYS.md) — where to get keys, what is
  actually free (verified 14 Nov 2026), paid providers, custom endpoints.
- [`docs/TOOLS.md`](docs/TOOLS.md) — every tool and action, and what was
  deliberately left out and why.
- [`docs/CUSTOMIZE.md`](docs/CUSTOMIZE.md) — change the app by talking to
  the agent; the agent proposes, the human applies code changes, the
  agent verifies with the tests-must-pass gate.
- [`app/tests/TEST-REPORT.md`](app/tests/TEST-REPORT.md) — test evidence,
  model names, timings, and the live-vs-mocked boundary.
