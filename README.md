# Skill Arcade

A drag-and-drop skill flowchart for a single coding session. Built from a separate copy of Agent Arcade with its Three.js canvas, pixel characters and provider controls.

## Run on your Mac

Use Node.js 20.3 or newer. From this folder:

```sh
npm ci
npm start
```

Open http://127.0.0.1:3001. For the Codex provider, install the Codex CLI and run `codex login`. Set `PORT` to change the port or `CODEX_BIN` to choose a CLI executable.

## Build and run a flow

1. Open **Run brief** and describe the result you want.
2. Drag skills from the library or tap a skill to add it. Select a node to edit its Markdown instructions and step directions. The bundled definitions live in `skills/*/SKILL.md`. Add another folder containing a SKILL.md under skills/ and reload to see it in the picker. Each node takes a copy of the Markdown instructions when added. A **Custom skill** lets you enter instructions directly.
3. Drag a circular port onto another skill to create a directed route. In **Routes**, choose the entry skill and describe the conditions on outgoing paths.
4. Set **Max steps** and select **Run workflow**. The server snapshots the flow and executes one skill at a time. A single outgoing edge is automatic. At a branch, the skill chooses one allowed destination based on the route conditions. Route conditions are natural-language instructions evaluated by the model. A terminal skill finishes the run. The step limit bounds loops.
5. Open **Archives** to download a run ZIP. It contains the flow definition, trace, each step’s version of the files, and an `output/` folder with the latest versions.

The starter flow plans, builds, reviews, and delivers. Review can route back to Build with feedback. The next skill receives the brief, prior results, and the latest text artifacts. Binary files are listed by name. Skills produce code and other artifacts as structured file outputs. The runner does not execute generated programs.

## Providers and session continuity

Codex steps start a persistent CLI thread and resume its ID for subsequent Codex steps in the same run. Separate runs get separate threads. **App options** selects a default provider. Each skill can inherit it or choose its own Codex model or OpenAI-compatible local endpoint. Local model steps use the stored run history and files. The backend connects to the configured address and uses the supplied model ID or the first model listed by the server. A local-only workflow needs no Codex sign-in.

The browser stores the flow under `skill-arcade-v1`. The backend saves runs in this project’s `sessions/` directory.
