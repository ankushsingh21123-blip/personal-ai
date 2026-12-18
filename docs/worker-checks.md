# Checking one Piplet run

Use a fresh checkout of `main` before starting the regular server. The worker test refuses to use a checkout containing `app/.env.local`. Use Node 24.22.1 and a local Chrome installation or Playwright Chromium.

```sh
cd app
npm ci
npm run test:workers
npm run bench
```

## What changed

The regression fixture submits a form by mouse and keyboard while the first request is still pending. Before the form fix, it recorded four requests. With the guard it records one. A separate test sends two immediate submits at 390px to a local server, then reloads the page and checks the SQLite history for exactly one entry.

Four of the five worker lifecycle tests failed before the fix. A failed insert could leave partial records, a freeze or timeout could leave workers marked running, and cutting JSON in the middle of a string made a valid result look like a tool error. The fixes group database changes into transactions, stop further work at worker boundaries, and preserve a valid JSON preview for oversized results.

## Keyboard retry and interrupted workers

At a 390px viewport, the browser test selects Telugu and enters a Telugu goal. Tab and Enter activate the Run button. A simulated 503 leaves the draft focused. Pressing Enter twice during retry reaches the real local API once. The test reloads the page and checks the saved history and language.

The server checks for unfinished runs on startup and on each scheduler tick. Runs older than ten minutes are marked failed when the recorded local owner has exited. Recovery skips active runs, owners whose status cannot be determined and recent runs. Older records without ownership markers use the same age limit. Recovery never repeats a task. A separate process test uses a temporary disk database to check restart behavior.

## Local evidence

On a Windows x64 machine with Node 24.22.1, all 30 checks in this focused suite passed. It starts a dedicated loopback server with an ephemeral token and an in-memory SQLite database. Browser checks include delayed replies, failed requests, draft recovery, a history refresh and layouts in English, Hindi and Telugu. The REA integration check lists tools and requests reference guidance when installed. It does not open any binary.

[Raw benchmark results](workers-windows.json) include one three-worker run in 23.87 ms, one DOM-based click on a local fixture in 85.42 ms and one stdio exchange in 126.26 ms. These single timings vary by machine. The benchmark used local checks without cloud inference. It did not measure visual model performance. The separate desktop agent was offline.

This run covers the worker and browser changes only. It does not certify the entire repository, integration with live accounts or the performance of a trained model. For earlier work, see the [historical report](../app/tests/TEST-REPORT.md).
