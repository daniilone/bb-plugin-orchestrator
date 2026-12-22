---
name: orchestrator
description: Configure orchestrators and reusable workers and assign work in BB threads.
---

Open **Orchestrator** in BB settings. Create workers with the instructions,
provider, model and default reasoning level they should use. Select existing
workers in each orchestrator's **Worker pool**. A global orchestrator can
use global workers. An orchestrator in a space can also use its local workers.

Use **New agent thread** or select an Orchestrator profile in the Project
Workspace composer. The orchestrator assigns work directly to worker threads.
It can override a worker's reasoning level for one assignment within the
configured model's supported levels. Use the same assignment ID for
follow-ups and results.

With **Reserve Provider** enabled, add reserve routes in execution order.
Workers can switch to a reserve on provider failure. Orchestrators can switch
only during startup, before any successful turn or worker assignment.
