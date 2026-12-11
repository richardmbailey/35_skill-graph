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

**Local model** sends prompts to your configured endpoint. It cannot use file tools. For local work that requires file access, select **Codex + local model** and specify an installed model. Check any steps set to **Specify for this skill**. The app asks before a mixed workflow uses standard Codex.

Select **Review workflow** to check the routes and files passed between steps. Workflows using a local provider receive on-device checks. With standard Codex, you can also send the brief, workflow and skill instructions for suggestions after confirming. Preview the changes in **Review details** before saving.

In **General Research**, App options lets you lower the limits for the whole run. The defaults allow two clarifications or reframes in total, three investigation batches and two manuscript revisions. Set tighter limits from the brief here to enforce them automatically. Once a requested activity reaches its limit, the workflow goes to the reporting step. Resume counts completed steps and reuses finished workers within an interrupted batch.

Message board connections control which skills receive posts automatically. Other skills can still see earlier posts through a shared conversation or workspace. Keep confidential information off these boards. An independent reviewer starts a fresh conversation with the brief, evidence paths, connected posts and any instructions sent through the preceding human review or prompt blocks.

During a run, Skill-graph passes returned evidence between steps and records which version each step received. The execution log shows when a revision needs another check and when the reviewer has reassessed it. Open **Archives** to inspect the prompts or download the files.

If you stop a step, wait for the worker to exit and check the workspace for partial changes before resuming. An invalid route decision is kept with the recorded prompt so you can inspect it and retry the step. If an older run already saved an unusable decision, Resume asks before repeating the producing step and retains the original records.

## Development checks

Run `npm test` for the automated suite. For the optional editor checks, run `node scripts/check-browser.js` with Playwright and Chromium installed. You can set `PLAYWRIGHT_PATH` and `CHROMIUM_PATH` to existing installations. The browser test uses a disposable copy and simulated provider calls.

The footer reads the version from `package.json`. Run `npm run check:release` at the tagged commit to compare the package and lockfile with the Git tag. Before tagging, pass the intended tag as an argument, for example `npm run check:release -- v0.1.2`.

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
