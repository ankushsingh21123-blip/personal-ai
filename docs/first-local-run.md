# Run Piplet locally on Windows

Use a fresh checkout of the `main` branch and a new PowerShell window. Choose Node **24.22.1 or later in the 24.x line**. Start at the repository root with no provider credentials configured. Installing dependencies needs npm registry access unless everything is cached.

```powershell
Set-Location app
node --version
npm.cmd ci
```

For an optional check before first startup, run `npm.cmd run test:workers` with Chrome or Playwright Chromium installed. This check needs a clean checkout without a local token file.

After installation, you can disconnect from the internet. For this session, use an empty workspace and a separate SQLite file.

```powershell
$demo = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
$env:WORKSPACE = (New-Item -ItemType Directory -Path $demo).FullName
$env:PIPLET_DB_PATH = Join-Path $demo 'demo.db'
$env:DISABLE_SCHEDULER = '1'
$env:HOST = '127.0.0.1'
$env:PORT = '3100'
node server.js
```

Open <http://127.0.0.1:3100>. In the local prompt, enter just the value of `ANKU_TOKEN` generated in `app/.env.local`. Keep it private.

Under **Sub-agents**, type “List the workspace and check for existing routines.” Select **Run sub-agents**. Expect a summary beginning `Sub-agents completed 3/3 tasks`, role statuses, elapsed milliseconds and a history entry. Completion counts workers. Individual checks may still fail.

This form uses local checks without a model, desktop agent or Chromium download. Cloud model calls need connectivity and a provider key. Offline model inference requires a running local provider such as Ollama with a model already downloaded.

**Troubleshooting**

- `REFUSING TO START` — check `node --version` in this window. Switch from Node 25 to the supported 24.x version above.
- `401` — close the tab, open a new one and enter this checkout’s token again.

Press **Ctrl+C** to stop. Close PowerShell to discard the overrides. The temporary directory and local token file remain on disk.
