# Orchestrator

Orchestrator is a BB plugin that assigns work directly to reusable workers.
Open **Orchestrator** in settings to create profiles in **Workers** and
**Orchestrators**. Each profile has its own instructions, provider, model and
reasoning level. Select existing workers in an orchestrator's **Worker pool**.
Global workers are available to all orchestrators. Workers saved in a space
are available to orchestrators in that space.

Open **New agent thread** from Orchestrator settings to start a chat with a
profile. In Project Workspace, use **Orchestrator** beside the composer to
select a profile or view its worker pool. A worker runs in a child thread of
the orchestrator. Follow-ups and results use the same assignment ID.

An orchestrator can override the worker's reasoning level when assigning a
task. It can choose a level supported by the configured model. The override
applies to that assignment. The worker's saved defaults and reserve routes
are reused by other assignments.

## Reserve providers

With **Reserve Provider** enabled, add reserve provider and model pairs in
the order BB should try them. Worker assignments can continue on a reserve
after a provider failure, such as a quota limit. Results and follow-ups keep
their assignment ID. Provider Retry retains ownership of retries it has
already scheduled.

An orchestrator can use a reserve during startup, before a successful turn
and before it assigns any workers. The restriction persists after assignments
finish.

## Upgrading from teams

On first startup, existing workers are imported into their original scope.
Existing orchestrators receive worker pools built from their former team
selections. Former standalone team profiles become orchestrator profiles with
the same display name, execution settings and workers. Existing thread
history and legacy assignments remain available through compatibility paths.

## Local development

    npm ci
    npm run typecheck
    npm test
    npm run build
    bb plugin install .
