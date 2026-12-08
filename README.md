# Skill-graph

Skill-graph lets you connect skills on a canvas and run them as a workflow. A software workflow can send a change back for repair. A research workflow can send several agents to investigate a question, share findings on a board and ask a fresh reviewer to challenge the result.

## Run on your Mac

Use Node.js 20.3 or newer. To install beta **v0.1.1**, clone the tag with a GitHub account that has access to this repository. If you downloaded the tagged source as a ZIP, open its extracted folder and start with `npm ci`.

```sh
git clone --branch v0.1.1 https://github.com/richardmbailey/35_skill-graph.git
cd 35_skill-graph
npm ci
npm start
```

Open [Skill-graph on your Mac](http://127.0.0.1:3001). You can explore the examples immediately. To run them with Codex, install the Codex CLI and run `codex login`. Set `PORT` to change the port or `CODEX_BIN` to choose a CLI executable. Workflows that verify a test audit also use `python3`.

## Included workflows

Open **Workflows** in the left sidebar. Each example ships with the skills it uses.

| Workflow | Shipped revision | What to try |
|---|---:|---|
| Five-skill software workflow | 2 | Follow a brief through planning, implementation, review, testing and handoff. |
| Software development with review loops | 8 | Follow conditional routes, review a proposed change and send it back for repair. |
| General Research | 11 | Watch parallel trials post to the shared board, then follow interpretation, independent review and manuscript revision. |
| Theoretical research and grant writing | 7 | Start with a theoretical argument or a funding call and follow its review process. |

For a first run, open **Five-skill software workflow**, select **Initial prompt** and enter a small task, such as writing a function that counts words and testing it on empty input. Check the provider in **App options**, then select **Run workflow**. Keep the tab open while the graph advances. **Archives** holds the execution log and returned files.

## Skill library

The palette and Inspector read the project’s `skills/` folder. Opening the app or running a workflow does not import skills.

In **App options → Skill library**, choose which sources to include, then select **Import or refresh skills**. Codex, Claude and shared agent directories are available as sources. You can also add your own folder. Refresh copies each package’s instructions, scripts and references. It updates untouched copies and leaves local packages in place when their source disappears. When you have edited a copy or two sources use the same ID, choose which version to keep. **Create skill** saves a new skill directly in the local library.

Build, Test and Deliver are hidden from the Skills menu by default. Use **App options → Skill library → Show in menu** to change which skills and elements appear. Existing workflows can use every hidden item. A notice above the execution log names any items in the workflow that your current settings hide, and the run proceeds normally. Exclude a skill ID from import to have refresh skip it. The library folders and workflows are portable. Source locations, visibility, exclusions and refresh history belong to the local installation and live in `.skill-graph/`.

Each workflow step stores a library ID. A skill can declare sibling packages in the `dependencies` array of its `.skill-graph.json`. Skill-graph captures those packages at run start and supplies their locations when the step runs. For example, the software test builder receives its paired audit skill. The server checks audit evidence using the verifier supplied with the app.

## Build and run a flow

1. Select **Initial prompt** on the canvas and describe the result you want. Connect it to the first skill.
2. Click a library skill to preview its configuration, routes and shared `SKILL.md` in the Inspector. Drag the skill onto the canvas to add a step. Edit its file on disk to change the skill across workflows. Use **Configure → Step directions** to add instructions for just this occurrence of the skill. Saving a workflow records those directions and a reference to the skill.
3. Drag a circular port onto another skill to create a directed route. In **Routes**, describe the conditions on outgoing paths.
4. Set **Max steps** and select **Run workflow**. New graphs default to 50 steps and support up to 1,000. The server snapshots the flow and executes one skill at a time. A single outgoing edge is automatic. At a branch, the skill chooses one allowed destination based on the route conditions. A terminal skill finishes the run. Each Codex skill with tool access has up to 15 minutes per turn.
5. Open **Archives** to download a run ZIP. It contains the flow definition, trace, each step’s version of the files, and an `output/` folder with the latest versions. Skill-graph records execute permissions when a returned file matches the workspace copy. For older runs, the ZIP can recover those permissions when the workspace still has the same file contents.

Expand **View prompt** on a log entry to see the messages Skill-graph sent, including step directions, previous results and files included as context. For new runs, the prompt includes the skill text captured at run start. Failed attempts are retained. **Archives → View log** reopens a recorded run, and ZIP downloads include the captured prompts. Drag the divider above the log to give it more room. With the divider focused, use the up and down arrow keys. The canvas zooms to fit when its space becomes small, and you can adjust it with the zoom buttons.

At the start of a run, Skill-graph copies each referenced skill’s full folder, including scripts and reference files, into `captured-skills/`. The ZIP includes these folders and a manifest identifying each step’s source and SHA-256 digest. Every visit to a step uses this capture, including parallel workers and independent reviewers. A fresh run picks up later edits on disk.

Choose **Archives → View log → Replay run** to start a new run with the archived graph, initial prompt, step directions and skill folders. The model generates new answers. Models, external services, data outside the captured folders and separately invoked tools can change between runs. Older archives remain readable. When you resume an older run, Skill-graph captures the skills available at that point for its remaining turns. Full replay is available for runs captured from the start.

**Resume workflow** continues an unfinished run from its saved step, including after a skill error. The restored log includes routes, files and recorded failures. In **App options**, you can pause a workflow when a skill chooses the same rework route for the same blocker on consecutive visits. A human response between visits starts a new comparison.

Use **Workflows** in the left sidebar. **New** starts a draft with an editable software brief in the **Initial prompt**. Enter a name and choose **Save** to store the graph, or choose **Save as** to save an independent copy. Select an entry to open it, or choose **Reload** to return to the latest saved revision. Skill-graph asks before replacing unsaved work. Saved workflows live in the local `workflows/` directory, link to the same on-disk skills, and open with an empty **Initial prompt**.

Each run saves a scan of the submitted graph in `connections.json` alongside `workflow.json`. The runner reads the active node’s entry when it builds a prompt. The entry lists incoming and outgoing connections, outcome destinations, board membership, and declared outputs. When a parallel trial plan becomes available, the runner writes `trials/step-NNNNN/connections.json` with the actual workers, permitted peer notes and expected files. Board contents and evidence are gathered for the current step. Both connection records are included in downloaded run archives.

In a skill’s **Configure** tab, enter one required file per line. Use `ready => research/trial-plan.json` for a file required only on the `ready` outcome. **Require a post on each connected board** derives the writable paths from the board connections at run start. A disconnected skill receives an explicit instruction to return its ordinary deliverables without posting. A research trial assignment can declare a `requiredFiles` array of relative evidence paths. The runner checks these declarations before accepting the corresponding output.

The starter flow plans, builds, reviews, and delivers. Review can route back to Build with feedback. Skills with tool access can run scripts and work on files in a shared workspace created for the run. Archives include the files each step returns as structured output. The live workspace stays under `sessions/<run-id>/workspace/`.

To steer a workflow partway through, add **Prompt message** from the left picker. Connect the preceding block to it and give it one outgoing connection. **Text to append** is added after the incoming result, or after the **Initial prompt** when the message comes first. The block passes the combined text along without a model call. You can chain several messages, and the execution log shows the text each block passed on.

Add **If** after a Test step that saves audit evidence using the `rb-audit-test-suite` coordinator. Set **Audit state folder** to the folder inside the run workspace that contains `state.json`. Connect both destinations and select **Pass** or **Fail** in **Routes**. If asks the coordinator to validate the evidence. A verified pass takes **Pass**. A recorded failed check or review requiring revision takes **Fail**. Missing, stale, or inconclusive evidence pauses the run. The execution log shows the audit status, check outcomes, and chosen route.

For a repair loop, connect **Fail** to a repair step and connect that step back to Test. Set **Retry limit** on If to the number of repair attempts to allow in one run. Use `0` to stop on the first failure, or leave it blank to use the workflow-wide step limit. On a retry, Test must record a new assessment round in the same audit folder. If stops when a failed result reaches the retry limit or the audit coordinator has no more rounds. A verified pass can still take **Pass** after the last allowed repair.

For other decisions, set **Outcome source** to **Skill outcome** and connect at least two destinations. Give each outgoing route a unique label in **Routes**, such as `approved`, `needs_changes`, or `blocked`. The preceding skill receives those choices and returns a structured `outcome` alongside its explanation. You can put a **Prompt message** between that skill and If. If matches the label exactly and logs the source, outcome, reason, and destination. A missing or unmatched outcome pauses the run.

Add **Human review** when you want the workflow to wait for you. The dialog shows the previous step’s result, the files it returned, and any question you set in the inspector. After a test audit If, it also shows the preceding skill’s result, which can document checks outside the audit and any outstanding evidence. Connect multiple destinations to offer choices and name them in **Routes**. A single connection continues to that destination after review. Set **Written response** to **Optional**, **Required**, or **Off**. Use the dialog’s action button to submit your review. The execution log records your decision and response, and the next skill receives them in the same session. **Review later** leaves the run paused. The same browser restores your draft choice and response when you resume the run, including after a refresh. Use **Resume workflow** or reopen the pending run from **Archives**.

Mark an outgoing Human review route **Major rewrite** to require feedback and start a fresh audit cycle in the same workspace. Connect it to the first skill that should act on the feedback. Set **Audit evidence for** on each skill that writes or reviews the audit, and choose the If block that validates it. After a rewrite, those skills receive the new audit folder. Earlier audit files stay in the workspace and their decisions stay in the log. Each cycle has its own repair budget.

Enable **Read files in the run workspace** on a project-library skill using Codex when it needs to inspect files. After accepting an audited build, the skill checks the evidence again before reading it. It can return documentation as a file in the run archive.

## General Research

Open **Workflows → General Research** and enter a research question in **Initial prompt**. Include paths to any existing data, the contribution you want, available resources, and the form the result should take. For example, you might ask for a comparison of two forecasts on held-out sites, a simulation of a proposed mechanism, or a derivation and counterexample search for a conjecture.

The workflow checks prior work and feasibility, compares possible approaches and designs an investigation. The design returns `research/trial-plan.json` with one to three distinct assignments. The **Parallel trials** node starts each assignment in a fresh Codex conversation with its own writable directory. Each worker can build and run code or develop a mathematical argument. The **Skills** tab holds runnable skills. **Elements** holds Initial prompt, Prompt message, If, Human review and Message board. Drag a Message board onto the canvas, name it, and connect its port to each participating skill. A dashed line marks membership. A skill can join several boards. Concurrent workers can post and read findings during their trial. Later connected skills receive the earlier posts. Select the board to read its notes. Disconnect the skill or remove the board to stop that exchange on the next run. The author then reads their archived results, compares contrary evidence, and records shared assumptions and outstanding questions in `research/execution.md`. The log identifies the participating trials. The archive includes their reports, board notes, recorded shell commands and returned files under `output/trials/`.

**Test the claims** and **Peer review** each use a fresh conversation by default. Select either node, open **Configure**, and change **Review in a fresh Codex conversation** to choose independently for that review. Fresh reviewers get the initial brief and paths to the latest evidence. The author gets their findings when work continues. Scientific objections can send the project back to the design or to a different approach. Text revisions go back through manuscript review.

The graph runs without human review unless you insert a **Human review** block. Keep the running app page open while it advances the graph. The archive includes `output/research/summary.md` and, when the investigation reaches manuscript review, `output/research/manuscript.md`. A known answer, a negative result, or a precise explanation of an evidence gap can also finish a run.

## Providers and session continuity

For a run using Codex, the **Initial prompt** starts the main conversation. Ordinary Codex steps share that conversation. Parallel workers and independent reviewers use fresh conversations and receive the evidence supplied by their steps. Skills with tool access can read archived outputs on disk as needed. A transition from a local model back to Codex includes a one-time handoff for work that occurred outside the Codex session. Separate runs start separate sessions. App-specific instructions and connector permissions follow the CLI environment.

**App options** selects a default provider for skills in the project’s `skills/` folder. Those nodes can also choose a Codex model or an OpenAI-compatible local endpoint. Local model steps receive the initial prompt, stored run history, and files. The backend uses the supplied model ID or the first model listed by the server. A local-only workflow needs no Codex sign-in.

Set the default Codex model and reasoning effort in **App options**. Enable **Check browser availability before the first step** to record a browser check in the execution log, archive and planning prompt. On macOS, the check renders a local page in the isolated Chromium runner described below. If the runner is unconfigured, the log gives setup guidance and the workflow continues. Ordinary workflows can run with this option off.

On Linux the check launches Chrome or Chromium in the Codex workspace sandbox. Setting `SKILL_GRAPH_CHROME_BIN` explicitly selects that sandbox check on any platform. Desktop Chrome can abort during macOS application registration inside this sandbox. The Mac default avoids launching it there. [Codex issue #30043](https://github.com/openai/codex/issues/30043)

### Isolated live tests

Build the runner image on a local Docker engine and start Skill-graph from the same terminal. For a separate engine such as Colima, add `--context` to the Docker commands and set `SKILL_GRAPH_DOCKER_SOCKET` to its local Unix socket before starting Skill-graph.

```sh
docker build -t skill-graph-isolated-tests:1 ./isolated-test-runtime
export SKILL_GRAPH_ISOLATED_TEST_IMAGE="$(docker image inspect --format '{{.Id}}' skill-graph-isolated-tests:1)"
npm start
```

Enable **Run isolated tests after this skill** in that skill’s Configure view. The skill returns `.skill-graph-test.json` with `entry` and `files`, plus the full contents of the listed files. Include the JavaScript test entry in `files`. The runner copies those files into a fresh container and calls `node --test` on the entry. Playwright and Chromium are available. The container has a private loopback interface, no external network, and no host mounts. Each run records the exit code, output and tested file digests in the execution log and archive. With no manifest, the log records that the skill requested no isolated tests.

Choose **Codex + local model** under **App options** to use Ollama or LM Studio with the Codex session and library skills that use tools. Enter an already-installed model ID. Local Codex launches disable app and plugin discovery to reduce startup context. Ollama steps that use tools receive the JSON format in their prompt so the model can emit tool calls. Skill-graph parses and checks their replies before saving results. Each workflow uses one Codex runtime for its Codex steps. The separate **Local model** option continues to send requests directly to a Chat Completions endpoint.

The browser stores the flow under `skill-arcade-v1`. The backend saves runs in this project’s `sessions/` directory.

## Test the installation

Run `npm test` from the project folder with Node.js and Python 3 available. The suite starts temporary loopback servers and uses test providers. To check the actual Mac browser runner, configure Docker as described under **Isolated live tests**, enable **App options → Check browser availability before the first step**, then start a workflow. The **Browser preflight** entry in the execution log names the runner and records whether Chromium rendered the test page.
