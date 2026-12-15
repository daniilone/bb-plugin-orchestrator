# Orchestrator

Orchestrator is a standalone BB plugin for agent teams, coordinators, and
delegation. It adds **Orchestrator** and **Team chat** to ordinary BB threads.
Open **Orchestrator** in BB to manage global and project profiles.
In new and existing threads, click **Orchestrator** beside the microphone to open
the **Orchestrators** and **Teams** tabs. To start a new thread with a profile,
select a profile and send your first message with the send button or Enter. The selected profile appears in the draft and is applied before the first turn.
Use **Show global profiles** to include or hide the global library, and the info icon
to review a profile's details. Click the active profile again or turn off
**Active** to clear the selection from the thread.

Teams consist of a lead and workers with their own models and instructions.
Coordinators share a short plan before assigning work or sending a revision to a
team. Leads handle straightforward tasks directly and delegate when workers can
contribute specialized expertise, handle independent work, provide a separate
check, or fulfill an explicit request for a worker. Global profiles are available
across projects. Project profiles are scoped to their project.

Coordinators can use `orchestrator_follow_up_team` with the latest assignment ID
to send a revision to the same team lead. Use `newRound: true` after the lead
finishes a completed assignment. The new round stays in the same team chat and
has its own assignment ID for reading its status and report. Earlier reports
remain available under their original IDs. Use a new delegation for unrelated work.

Project Workspace can use Orchestrator when both plugins are installed. Its
profile editor, composer, badges and team chat use the same profiles and state
as the standalone plugin.

The libraries start empty. Profiles and thread data from versions of Project
Workspace with embedded agent teams are stored under that plugin's namespace.

## Reserve models

With a compatible **Reserve Provider** plugin enabled, each coordinator, team
lead and worker profile offers **Add reserve**. Add provider/model pairs in
the order BB should try them. Saved profiles still work when the integration
is unavailable.

Provider Retry retains ownership of any retry it has scheduled. Once Reserve
Provider takes over, a model on the current provider can continue in the same
thread. A different provider runs in a linked Orchestrator thread with the
same role, request and available workspace. The assignment keeps its original
ID, so results and follow-up messages reach the current attempt. If a team lead
switches, its workers keep running and the new lead joins the same team chat.
The chat reports the reason, the next model and the final outcome.

## Local development

```sh
npm ci
npm run typecheck
npm test
npm run build
bb plugin install .
```
