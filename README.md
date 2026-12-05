# Skill-graph

A drag-and-drop skill flowchart for a single coding session. Built from a separate copy of Agent Arcade with its Three.js canvas, pixel characters and provider controls.

## Run on your Mac

Use Node.js 20.3 or newer. From this folder:

```sh
npm ci
npm start
```

Open http://127.0.0.1:3001. For the Codex provider, install the Codex CLI and run `codex login`. Set `PORT` to change the port or `CODEX_BIN` to choose a CLI executable.

## Build and run a flow

1. Select **Initial prompt** on the canvas and describe the result you want. Connect it to the first skill.
2. Drag or click a skill in the library. The library includes skills from your local Codex installation. An installed skill node links to its original `SKILL.md`, so Codex can use the skill's supporting files and pick up edits to the source. Use **Step directions** to give a node instructions specific to this flow. Use **Custom skill** to write instructions directly in the app.
3. Drag a circular port onto another skill to create a directed route. In **Routes**, describe the conditions on outgoing paths.
4. Set **Max steps** and select **Run workflow**. New graphs default to 50 steps and support up to 1,000. The server snapshots the flow and executes one skill at a time. A single outgoing edge is automatic. At a branch, the skill chooses one allowed destination based on the route conditions. A terminal skill finishes the run. Each installed Codex skill has up to 15 minutes per turn.
5. Open **Archives** to download a run ZIP. It contains the flow definition, trace, each step’s version of the files, and an `output/` folder with the latest versions.

Expand **View prompt** on a log entry to see the messages Skill-graph sent, including step directions, previous results and files included as context. For installed skills, the log shows the skill message from Codex when available, or the skill file as it was read before the turn. Failed attempts are retained. **Archives → View log** reopens a recorded run, and ZIP downloads include the captured prompts. Drag the divider above the log to give it more room. With the divider focused, use the up and down arrow keys. The canvas zooms to fit when its space becomes small, and you can adjust it with the zoom buttons.

Use **Workflows** in the left sidebar. **New** starts a blank draft. Enter a name and choose **Save** to store the graph, or choose **Save as** to save an independent copy. Select an entry to open it, or choose **Reload** to return to the latest saved revision. Skill-graph asks before replacing unsaved work. Saved workflows live in the local `workflows/` directory, link to the same installed skills, and open with an empty **Initial prompt**.

The starter flow plans, builds, reviews, and delivers. Review can route back to Build with feedback. Installed skills can run scripts and work on files in a shared workspace created for the run. Archives include the files each step returns as structured output. The live workspace stays under `sessions/<run-id>/workspace/`.

To steer a workflow partway through, add **Prompt message** from the left picker. Connect the preceding block to it and give it one outgoing connection. **Text to append** is added after the incoming result, or after the **Initial prompt** when the message comes first. The block passes the combined text along without a model call. You can chain several messages, and the execution log shows the text each block passed on.

Add **If** after a Test step that saves audit evidence using the installed `rb-audit-test-suite` coordinator. Set **Audit state folder** to the folder inside the run workspace that contains `state.json`. Connect both destinations and select **Pass** or **Fail** in **Routes**. If asks the coordinator to validate the evidence. A verified pass takes **Pass**. A recorded failed check or review requiring revision takes **Fail**. Missing, stale, or inconclusive evidence pauses the run. The execution log shows the audit status, check outcomes, and chosen route.

For a repair loop, connect **Fail** to a repair step and connect that step back to Test. Set **Retry limit** on If to the number of repair attempts to allow in one run. Use `0` to stop on the first failure, or leave it blank to use the workflow-wide step limit. On a retry, Test must record a new assessment round in the same audit folder. If stops when a failed result reaches the retry limit or the audit coordinator has no more rounds. A verified pass can still take **Pass** after the last allowed repair.

For other decisions, set **Outcome source** to **Skill outcome** and connect at least two destinations. Give each outgoing route a unique label in **Routes**, such as `approved`, `needs_changes`, or `blocked`. The preceding skill receives those choices and returns a structured `outcome` alongside its explanation. You can put a **Prompt message** between that skill and If. If matches the label exactly and logs the source, outcome, reason, and destination. A missing or unmatched outcome pauses the run.

Add **Human review** when you want the workflow to wait for you. The dialog shows the previous step’s result, the files it returned, and any question you set in the inspector. Connect multiple destinations to offer choices and name them in **Routes**. A single connection continues to that destination after review. Set **Written response** to **Optional**, **Required**, or **Off**. Use the dialog’s action button to submit your review. The execution log records your decision and response, and the next skill receives them in the same session. **Review later** leaves the run paused. The same browser restores your draft choice and response when you resume the run, including after a refresh. Use **Resume workflow** or reopen the pending run from **Archives**.

## Providers and session continuity

The **Initial prompt** opens a Codex session. Each Codex skill is applied as a new turn in that same session, following the graph. Codex steps rely on the shared conversation for earlier results. Installed skills can read archived outputs on disk as needed. A transition from a local model back to Codex includes a one-time handoff for work that occurred outside the Codex session. Separate runs start separate sessions. App-specific instructions and connector permissions follow the CLI environment.

**App options** selects a default provider for bundled and custom instruction nodes. Those nodes can also choose a Codex model or an OpenAI-compatible local endpoint. Local model steps receive the initial prompt, stored run history, and files. The backend uses the supplied model ID or the first model listed by the server. A local-only workflow needs no Codex sign-in.

Choose **Codex + local model** under **App options** to use Ollama or LM Studio with the Codex session and standalone installed skills. Enter an already-installed model ID. Local Codex launches disable app and plugin discovery to reduce startup context. Ollama steps that use tools receive the JSON format in their prompt so the model can emit tool calls. Skill-graph parses and checks their replies before saving results. Each workflow uses one Codex runtime for its Codex steps. The separate **Local model** option continues to send requests directly to a Chat Completions endpoint.

The browser stores the flow under `skill-arcade-v1`. The backend saves runs in this project’s `sessions/` directory.
