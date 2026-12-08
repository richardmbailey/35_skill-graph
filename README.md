# Skill-graph

Skill-graph is a local web app for building and running AI workflows. Each skill gives an agent instructions for one task. Drag skills onto the canvas and connect them to choose what happens next. A workflow can send work back for revision, ask a person to review it, or let parallel agents share findings on a message board.

## Included workflows

| Workflow | What it does |
| --- | --- |
| Five-skill software workflow | Plans, builds, reviews, tests and hands off a small software project. |
| Software development with review loops | Adds human review and sends work back for repair when checks fail. |
| General Research | Checks prior work, runs parallel trials and asks independent reviewers to challenge the findings and manuscript. |
| Theoretical research and grant writing | Develops and reviews a theoretical argument or drafts an application for a funding call. |

## Run on your Mac

Install Node.js 20.3 or newer, then start the app from the project folder.

```sh
npm ci
npm start
```

Open [Skill-graph in your browser](http://127.0.0.1:3001). To use Codex, install the Codex CLI and run `codex login`.

1. Open **Workflows** and choose an example. All four include the skills they need.
2. Select **Initial prompt** and describe the result you want.
3. Choose your provider in **App options**, then select **Run workflow**. Keep the tab open to watch the steps run.

Open **Archives** to review a run or download its files.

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
