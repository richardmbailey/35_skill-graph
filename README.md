# Skill-graph

Skill-graph is a local web app for building and running AI workflows. Each skill gives an agent instructions for one task. Drag skills onto the canvas and connect them to choose what happens next. A workflow can send work back for revision, ask a person to review it, or let parallel agents share findings on a message board.

## Included workflows

| Workflow | What it does |
| --- | --- |
| Simple software workflow | Plans, builds, reviews, tests and hands off a small software project. |
| Software development with review loops | Adds human review and sends work back for repair when checks fail. |
| General Research | Checks prior work, runs parallel trials and asks independent reviewers to challenge the findings and manuscript. |
| Theoretical research and grant writing | Develops and reviews a theoretical argument or drafts an application for a funding call. |

## Run on your Mac

Double-click **Start Skill-graph.command** in the project folder. It uses an existing Node.js 20.3+ and npm, or downloads a verified private copy into the project. It installs the app’s packages and opens Skill-graph in your browser. Keep the Terminal window open while you work.

For AI workflows, accept the launcher’s Codex setup prompt and complete the browser sign-in. You can skip this to explore the app or use a local provider. If you already have Node.js and npm, you can also run `npm start` and open [Skill-graph](http://127.0.0.1:3001).

1. Open **Workflows** and choose an example. All four include the skills they need.
2. Select **Initial prompt** and describe the result you want.
3. Choose your provider in **App options**, then select **Run workflow**. Keep the tab open to watch the steps run.

After wiring the canvas, select **Review workflow**. Where a step branches, Codex can suggest when each arrow should be taken using your goal and the connected steps. Preview the conditions and select **Save arrow conditions** or **Save changes**. The review also checks the files passed between steps. Open **Review details** to see all suggestions.

During a run, Skill-graph passes returned evidence between steps and records which version each step received. The execution log shows when a revision needs another check and when the reviewer has reassessed it. Open **Archives** to inspect the prompts or download the files.

<details>
<summary>Isolated live tests</summary>

For the optional Mac browser check, start Docker and run these commands from the project folder. If Skill-graph is already running, stop it first.

```sh
docker build -t skill-graph-isolated-tests:1 ./isolated-test-runtime
export SKILL_GRAPH_ISOLATED_TEST_IMAGE="$(docker image inspect --format '{{.Id}}' skill-graph-isolated-tests:1)"
npm start
```

Enable **Check browser availability before the first step** in **App options**. If your Docker engine uses a custom Unix socket, set `SKILL_GRAPH_DOCKER_SOCKET` to its path before starting the app.

</details>
