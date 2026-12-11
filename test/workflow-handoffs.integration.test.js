import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const artifact = (path, content) => ({ path, encoding: "utf8", content });
const stepPath = (step, file) => `/step-${String(step.number).padStart(5, "0")}/files/${file}`;

async function mockCodex() {
  const { appendFileSync, readdirSync, readFileSync, writeFileSync } = require("node:fs");
  const { randomUUID } = require("node:crypto");
  const { createInterface } = require("node:readline");
  const { setTimeout } = require("node:timers/promises");
  const args = process.argv.slice(2);
  if (args[0] === "app-server") {
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const result = method === "config/read" ? { config: {
        model: "test-default", model_reasoning_effort: "medium",
      } } : {};
      console.log(JSON.stringify({ id, result }));
    }
    return;
  }
  const prompt = readFileSync(0, "utf8");
  const thread = args.includes("resume") ? args.at(-2) : randomUUID();
  const scenario = JSON.parse(readFileSync(process.env.HANDOFF_SCENARIO, "utf8"));
  const trial = prompt.match(/^Assigned trial ([a-z0-9-]+)$/m)?.[1];
  const cwd = process.cwd();
  const log = (event) => appendFileSync(process.env.HANDOFF_LOG, JSON.stringify({
    thread, cwd, trial, ...event,
  }) + "\n");
  const output = args[args.indexOf("--output-last-message") + 1];
  let reply = scenario.reply;
  log({ event: "started", prompt, resumed: args.includes("resume"), sandbox: args[args.indexOf("--sandbox") + 1] });
  if (trial) {
    if (!scenario.trials?.some(({ id }) => id === trial)) throw Error("Unexpected research trial " + trial);
    const deadline = Date.now() + 4000;
    // A worker can finish only after both sibling processes have started.
    while (true) {
      const events = readFileSync(process.env.HANDOFF_LOG, "utf8").trim().split("\n").map(JSON.parse);
      if (scenario.trials.every(({ id }) => events.some(e => e.trial === id && e.event === "started"))) break;
      if (Date.now() > deadline) throw Error("Sibling research trial failed to start concurrently.");
      await setTimeout(20);
    }
    for (const file of readdirSync(".").filter(name => name.startsWith("board-post-"))) {
      writeFileSync(file, "Shared observation from " + trial);
    }
    console.log(JSON.stringify({ type: "item.completed", item: {
      type: "command_execution", command: "node inspect-evidence.js", exit_code: 0, status: "completed",
    } }));
    reply = {
      message: "Executed the fixture check for " + trial, nextSkill: "",
      files: [{ path: "evidence.json", encoding: "utf8", content: JSON.stringify({ trial }) }],
    };
  } else if (/^Opening turn →/m.test(prompt)) {
    reply = { message: "Acknowledged the brief.", files: [], nextSkill: "" };
  } else if (!prompt.includes("[" + scenario.skill + "]\nIncoming: ")) {
    throw Error("The expected skill " + scenario.skill + " did not run.");
  }
  writeFileSync(output, JSON.stringify(reply));
  log({ event: "finished" });
  console.log(JSON.stringify({ type: "thread.started", thread_id: thread }));
}

async function loadSimpleWorkflow() {
  return readJson(path.join(project, "workflows/five-skill-software/17.json"));
}

async function startRun(t, workflowId, workflow, goal) {
  const dir = await mkdtemp(path.join(tmpdir(), "skill-graph-handoff-test-"));
  let server;
  t.after(async () => {
    if (server?.exitCode === null && server.signalCode === null) {
      const closed = once(server, "close");
      server.kill();
      await closed;
    }
    await rm(dir, { recursive: true, force: true });
  });

  // Copy the server modules and shipped skill packages, leaving personal workflows and runs alone.
  const modules = (await readdir(project)).filter(name => name.endsWith(".js"));
  const mock = path.join(dir, "mock-codex.cjs");
  const scenario = path.join(dir, "scenario.json");
  const log = path.join(dir, "turns.jsonl");
  await Promise.all([
    ...[...modules, "package.json", "step-schema.json", "public", "skills", "runtime"].map(
      name => cp(path.join(project, name), path.join(dir, name), { recursive: true }),
    ),
    symlink(path.join(project, "node_modules"), path.join(dir, "node_modules")),
    writeFile(mock, "#!/usr/bin/env node\n(" + mockCodex.toString() + ")().catch(error => { console.error(error); process.exitCode = 1; });\n", { mode: 0o700 }),
    mkdir(path.join(dir, "workflows", workflowId), { recursive: true }),
  ]);
  await Promise.all([
    cp(path.join(project, "workflows", workflowId + ".json"), path.join(dir, "workflows", workflowId + ".json")),
    writeFile(path.join(dir, "workflows", workflowId, workflow.revision + ".json"), JSON.stringify(workflow)),
  ]);
  server = spawn(process.execPath, ["server.js"], {
    cwd: dir,
    env: { ...process.env, HOST: "127.0.0.1", PORT: "0", CODEX_BIN: mock, HANDOFF_SCENARIO: scenario, HANDOFF_LOG: log },
  });
  let stderr = "";
  server.stderr.on("data", chunk => { stderr += chunk; });
  const lines = createInterface({ input: server.stdout });
  const ready = await Promise.race([
    once(lines, "line").then(([line]) => line),
    once(server, "close").then(() => { throw Error(stderr || "Skill-graph exited before startup."); }),
  ]);
  const base = "http://127.0.0.1:" + ready.match(/\d+$/)[0];
  async function request(endpoint, body, status = body === undefined ? 200 : 201) {
    const response = await fetch(base + endpoint, {
      ...(body !== undefined && {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  const saved = await request("/api/workflows/" + workflowId);
  assert.equal(saved.revision, workflow.revision);
  const { id } = await request("/api/sessions", { ...saved.flow, goal });
  const url = "/api/sessions/" + id;
  const history = [];
  return {
    flow: saved.flow,
    history,
    archive: () => request(url),
    prompts: step => request(url + "/prompts/" + step.number).then(({ prompts }) => prompts),
    events: async () => (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse),
    readArtifact: (step, file) => readFile(path.join(dir, "sessions", id + stepPath(step, file)), "utf8"),
    tryStep: (code, result) => {
      return writeFile(scenario, JSON.stringify(result)).then(() =>
        request("/api/step", { session: id, expectedStep: history.length }, code));
    },
    async advance(skill, { message, files = [], trials, ...route } = {}) {
      await writeFile(scenario, JSON.stringify({
        skill, trials, reply: { message: message || "Fixture result for " + skill, files, nextSkill: "", ...route },
      }));
      const step = await request("/api/step", { session: id, expectedStep: history.length }, 200);
      assert.equal(step.skill, skill);
      history.push(step);
      return step;
    },
  };
}

async function stepPrompt(run, step, participant) {
  const prompts = await run.prompts(step);
  const record = prompts.find(record => record.participant === participant);
  assert.ok(record, `No recorded ${participant ?? "author"} prompt for ${step.skill}`);
  return record.messages[0].content;
}

test("Simple software workflow carries the rejection into a full recheck before delivery", { timeout: 30000 }, async t => {
  const workflow = await loadSimpleWorkflow();
  const run = await startRun(t, "five-skill-software", workflow, "Build a command that counts nonempty input lines.");
  const [plan, build, codeReview, test, deliver, review] = run.flow.skills.map(skill => skill.id);
  const planStep = await run.advance(plan, { files: [artifact("plan.md", "Count nonempty input lines.")] });
  const testCandidate = async (version) => {
    await run.advance(build, { files: [artifact("build-notes.md", "Candidate " + version)] });
    await run.advance(codeReview, { files: [artifact("review.md", "Inspected candidate " + version)] });
    return run.advance(test, { files: [artifact("test-results.md", "Checks for candidate " + version)] });
  };
  const firstTest = await testCandidate("one");
  const missing = await run.tryStep(500, {skill:review,reply:{message:"Accept",files:[],nextSkill:deliver}});
  assert.match(missing.error,/Missing required files: delivery-review.md/);
  assert.equal((await run.archive()).history.length,run.history.length);
  const rejection = await run.advance(review, {
    message: "The whitespace-only case still fails.", nextSkill: build,
    files: [artifact("delivery-review.md", "A whitespace-only line must count as empty.")],
  });
  assert.equal(rejection.next, build);

  const latestTest = await testCandidate("two");
  const approval = await run.advance(review, {
    message: "The whitespace-only case passes.", nextSkill: deliver,
    files: [artifact("delivery-review.md", "Both acceptance cases passed.")],
  });
  assert.equal(approval.next, deliver);
  const final = await run.advance(deliver, { files: [artifact("count-lines.mjs", "// Delivered fixture candidate\n")] });
  assert.equal(final.next, null);
  assert.deepEqual((await run.archive()).history, run.history);

  const repairedBuild = run.history[rejection.number];
  const requests = rejection.handoff.pending;
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.requestedAt, rejection.number);
  assert.equal(request.sourceStep, rejection.number);
  assert.equal(request.reviewer, review);
  assert.equal(request.gate, review);
  assert.equal(request.target, build);
  for (const step of run.history.slice(rejection.number, approval.number - 1)) {
    assert.deepEqual(step.handoff.rechecks, requests);
    assert.deepEqual(step.handoff.pending, requests);
  }
  assert.deepEqual(approval.handoff.rechecks, requests);
  assert.deepEqual(approval.handoff.pending, []);
  assert.deepEqual(approval.handoff.completed, requests);
  assert.deepEqual(final.handoff?.rechecks ?? [], []);
  const repairPrompt = await stepPrompt(run, repairedBuild);
  assert.match(repairPrompt, /Recheck/);
  const approvalPrompt = await stepPrompt(run, approval);
  assert.match(approvalPrompt, /Recheck/);
  for (const input of [
    { path: "plan.md", step: planStep.number },
    { path: "test-results.md", step: latestTest.number },
    { path: "delivery-review.md", step: rejection.number },
  ]) {
    assert.ok(approval.handoff.inputs.some(file => file.path === input.path && file.step === input.step));
    assert.ok(approvalPrompt.includes(input.path + " (step " + input.step + ")"), input.path);
  }
  assert.match(approvalPrompt, /Checks for candidate two/);
  assert.ok(!approvalPrompt.includes("test-results.md (step " + firstTest.number + ")"));
});

test("General Research keeps each return open until the revised evidence is independently checked", { timeout: 30000 }, async t => {
  const workflow = await readJson(path.join(project, "workflows/general-research/12.json"));
  const goal = "Check whether a weighted estimator is stable under two specified perturbations.";
  const run = await startRun(t, "general-research", workflow, goal);
  const board = content => artifact("board-posts/research-board-1.md", content);
  const researchFile = (name, content) => artifact("research/" + name + ".md", content);
  const note = (name, content, options) => ({
    files: [researchFile(name, content)], ...options,
  });
  await run.advance("question", note("question", "Is the weighted estimator stable?", { outcome: "proceed" }));
  await run.advance("question-outcome");
  await run.advance("feasibility", note("feasibility", "The fixture supplies known perturbations.", { outcome: "feasible" }));
  await run.advance("feasibility-outcome");
  await run.advance("approaches", note("approaches", "Check both perturbations independently."));

  async function investigate(batch) {
    const trialPlan = {
      trials: ["weights", "residuals"].map(check => ({
        id: check + "-batch-" + batch,
        task: "Perform the fixture " + check + " check for batch " + batch + ".",
        requiredFiles: ["evidence.json"],
      })),
    };
    const design = await run.advance("design", {
      outcome: "ready",
      files: [researchFile("design", "Investigation design for batch " + batch),
        artifact("research/trial-plan.json", JSON.stringify(trialPlan))],
    });
    await run.advance("design-outcome");
    const conduct = await run.advance("conduct", note("execution", "Executed batch " + batch, { trials: trialPlan.trials }));
    assert.deepEqual(conduct.trials.map(({ id, status }) => ({ id, status })),
      trialPlan.trials.map(({ id }) => ({ id, status: "completed" })));
    const events = await run.events();
    const workers = events.filter(event => trialPlan.trials.some(trial => trial.id === event.trial));
    const synthesis = await stepPrompt(run, conduct, "Research orchestrator");
    assert.deepEqual(workers.map(w => w.event), ["started", "started", "finished", "finished"]);
    for (const { id } of trialPlan.trials) {
      const worker = workers.find(w => w.event === "started" && w.trial === id);
      const workerResult = conduct.trials.find(trial => trial.id === id);
      assert.equal(workerResult.thread, worker.thread);
      assert.equal(worker.resumed, false);
      assert.equal(worker.sandbox, "workspace-write");
      assert.ok(worker.prompt.includes(stepPath(design, "research/trial-plan.json")));
      const trialDirectory = `trials/step-${String(conduct.number).padStart(5, "0")}/${id}`;
      assert.ok(synthesis.includes(trialDirectory + "/report.md → "));
      assert.ok(synthesis.includes("/" + trialDirectory + "/step-00001/files/report.md"));
      assert.deepEqual(JSON.parse(await run.readArtifact(conduct, trialDirectory + "/evidence/evidence.json")), { trial: id });
      const receipt = JSON.parse(await run.readArtifact(conduct, trialDirectory + "/commands.json"));
      assert.equal(receipt.commands[0].exitCode, 0);
    }
    assert.equal(new Set(workers.map(w => w.thread)).size, 2);
    assert.equal(new Set(workers.map(w => w.cwd)).size, 2);
    return { design, conduct };
  }

  const interpret = (content) => run.advance("interpret", { message: "Private author note for " + content,
    files: [researchFile("interpretation", content), board("Interpretation evidence: " + content)] });
  const challenge = (outcome, finding) => run.advance("challenge", { message: finding, outcome,
    files: [researchFile("challenge", finding), board("Independent finding recorded: " + outcome)] });
  const batchOne = await investigate(1);
  const interpretationOne = await interpret("Initial result misses a residual control.");
  const initialChallenge = await challenge("respond", "Explain the effect of the missing residual control.");
  const responseGate = await run.advance("result-outcome");
  const firstResponse = await interpret("The control is needed before a stability claim.");
  const repairVerdict = await challenge("repair-design", "Add the missing residual control to the second batch.");
  const repairGate = await run.advance("result-outcome");
  const batchTwo = await investigate(2);
  const interpretationTwo = await interpret("The check now includes the residual control.");
  const secondChallenge = await challenge("respond", "Describe the uncertainty under the new control.");
  const secondResponseGate = await run.advance("result-outcome");
  const secondResponse = await interpret("Uncertainty is bounded under the specified perturbations.");
  const support = await challenge("supported", "The evidence supports a bounded stability claim.");
  const supportedGate = await run.advance("result-outcome");
  assert.equal(supportedGate.next, "write");

  const draft = await run.advance("write", note("manuscript", "Draft claim needs a scope qualifier."));
  const peerReview = await run.advance("review", note("manuscript-review", "Specify which perturbations were tested.", {
    outcome: "revise-text", message: "Scope qualifier missing from the manuscript.",
  }));
  const revisionGate = await run.advance("manuscript-outcome");
  const revision = await run.advance("revise", { files: [
    researchFile("manuscript", "Revised claim is limited to the two tested perturbations."),
    researchFile("manuscript-revision", "Added test scope in response to peer review."),
  ] });
  const peerApproval = await run.advance("review", note("manuscript-review", "The scope qualifier matches the evidence.", {
    outcome: "ready",
  }));
  const readyGate = await run.advance("manuscript-outcome");
  const delivery = await run.advance("deliver", note("summary", "Delivered the independently reviewed manuscript."));
  assert.equal(delivery.next, null);
  assert.deepEqual((await run.archive()).history, run.history);

  const handoffs = [
    [responseGate, initialChallenge, "interpret", repairGate],
    [repairGate, repairVerdict, "design", secondResponseGate],
    [secondResponseGate, secondChallenge, "interpret", supportedGate],
    [revisionGate, peerReview, "revise", readyGate],
  ];
  for (const [gate, source, target, until] of handoffs) {
    assert.equal(gate.next, target);
    const pending = [{
      requestedAt: gate.number, reviewer: source.skill, gate: gate.skill, target, sourceStep: source.number,
    }];
    assert.deepEqual(gate.handoff.pending, pending);
    for (const step of run.history.slice(gate.number, until.number - 1)) {
      assert.deepEqual(step.handoff.rechecks, pending);
      assert.deepEqual(step.handoff.pending, pending);
    }
    assert.deepEqual(until.handoff.rechecks, pending);
  }
  assert.deepEqual(supportedGate.handoff.completed, secondResponseGate.handoff.pending);
  assert.deepEqual(readyGate.handoff.completed, revisionGate.handoff.pending);
  assert.deepEqual(supportedGate.handoff.pending, []);
  assert.deepEqual(readyGate.handoff.pending, []);
  assert.deepEqual(delivery.handoff?.rechecks ?? [], []);

  const reviewerTurns = [initialChallenge, repairVerdict, secondChallenge, support, peerReview, peerApproval];
  assert.equal(new Set(reviewerTurns.map(step => step.reviewerThread)).size, reviewerTurns.length);
  const events = await run.events();
  for (const reviewer of reviewerTurns) {
    const turn = events.find(event => event.thread === reviewer.reviewerThread);
    assert.ok(turn, reviewer.skill);
    assert.equal(turn.resumed, false);
    assert.equal(turn.sandbox, "read-only");
    assert.equal(reviewer.thread, run.history[0].thread);
    const prompt = await stepPrompt(run, reviewer, "Independent reviewer");
    assert.equal(prompt, turn.prompt);
    assert.ok(prompt.includes(goal));
    assert.doesNotMatch(prompt, /Private author note/);
  }
  const promptForResponse = await stepPrompt(run, firstResponse);
  assert.match(promptForResponse, /Recheck/);
  assert.ok(promptForResponse.includes(stepPath(initialChallenge, "research/challenge.md")));
  const repairedDesign = await stepPrompt(run, batchTwo.design);
  assert.match(repairedDesign, /Recheck/);
  assert.ok(repairedDesign.includes(stepPath(repairVerdict, "research/challenge.md")));
  const revising = await stepPrompt(run, revision);
  assert.match(revising, /Recheck/);
  assert.ok(revising.includes(stepPath(peerReview, "research/manuscript-review.md")));

  const challengeRechecks = [
    [repairVerdict, firstResponse, interpretationOne, batchOne],
    [secondChallenge, interpretationTwo, firstResponse, batchTwo],
    [support, secondResponse, interpretationTwo, batchTwo],
  ];
  for (const [review, current, previous, batch] of challengeRechecks) {
    const prompt = await stepPrompt(run, review, "Independent reviewer");
    assert.match(prompt, /Recheck/);
    assert.ok(prompt.includes(stepPath(current, "research/interpretation.md")));
    assert.ok(!prompt.includes(stepPath(previous, "research/interpretation.md")));
    assert.ok(prompt.includes(stepPath(batch.conduct, "research/execution.md")));
  }
  const reReview = await stepPrompt(run, peerApproval, "Independent reviewer");
  assert.match(reReview, /Recheck/);
  assert.ok(reReview.includes(stepPath(revision, "research/manuscript.md")));
  assert.ok(!reReview.includes(stepPath(draft, "research/manuscript.md")));
  assert.match(await run.readArtifact(draft, "research/manuscript.md"), /scope qualifier/);
  assert.match(await run.readArtifact(revision, "research/manuscript.md"), /two tested perturbations/);
});

test("an outcome must belong to the chosen destination, even through a Prompt message", async t => {
  const workflow = await loadSimpleWorkflow();
  const skill = id => ({ id, name: id, librarySkill: "review", provider: "codex", prompt: "" });
  const gate = id => ({ id, name: id, kind: "if", outcomeSource: "skill", prompt: "" });
  workflow.flow = {
    max: 10, entry: "choose",
    skills: [skill("choose"), { id:"message", name:"Message", kind:"prompt-message", prompt:"Follow up" },
      gate("first"), gate("second"), skill("yes"), skill("no")],
    edges: [["choose","message","first"],["choose","second","second"],["message","first",""],
      ["first","yes","accept"],["first","no","reject"],["second","yes","ready"],["second","no","blocked"]],
  };
  const run = await startRun(t, "five-skill-software", workflow, "Check the route.");
  const failed = await run.tryStep(500, { skill:"choose",
    reply:{ nextSkill:"message", outcome:"ready", message:"Wrong gate", files:[] } });
  assert.equal(failed.category, "routing");
  assert.match(failed.error, /accept, reject/);
  assert.equal((await run.archive()).history.length, 0);
  await run.advance("choose", { nextSkill:"message", outcome:"accept" });
  await run.advance("message");
  assert.equal((await run.advance("first")).next, "yes");
});

for (const max of [3, 1]) {
  test("General Research counts completed batches across resume and reports after " + max, {timeout:30000}, async t => {
    const workflow = await readJson(path.join(project, "workflows/general-research/12.json"));
    const limit = workflow.flow.visitLimits.find(limit => limit.steps.includes("conduct"));
    assert.equal(limit.max, 3);
    limit.max = max;
    const run = await startRun(t, "general-research", workflow, "Check the investigation allowance.");
    async function result(skill, outcome, files = [], trials) {
      const node = run.flow.skills.find(node => node.id === skill);
      for (const file of node.requiredFiles ?? []) {
        if (!files.some(f => f.path === file.path)) files.push(artifact(file.path, "Fixture " + skill));
      }
      if (node.requireBoardPost) files.push(artifact("board-posts/research-board-1.md", skill));
      return run.advance(skill, { outcome, files, trials });
    }
    await result("question", "proceed");
    await run.advance("question-outcome");
    await result("feasibility", "feasible");
    await run.advance("feasibility-outcome");
    await result("approaches");
    for (let i = 1; i <= max + 1; i++) {
      const trials = [{ id:"batch-" + i, task:"Check the data.", requiredFiles:["evidence.json"] }];
      await result("design", "ready", [artifact("research/trial-plan.json", JSON.stringify({trials}))]);
      const decision = await run.advance("design-outcome");
      if (i > max) {
        assert.equal(decision.next, "report");
        assert.equal(decision.visitLimit.used, max);
        assert.match(decision.message, /Investigation batches limit reached/);
        const report = await result("report");
        assert.match(await stepPrompt(run, report), /Investigation batches limit reached/);
        assert.equal(report.next, null);
        break;
      }
      assert.equal(decision.next, "conduct");
      if (i === 1) {
        // Fail synthesis once. Resume must reuse the worker and consume only one batch.
        const failure = await run.tryStep(500, {skill:"conduct",trials,reply:{message:"Missing file",files:[],nextSkill:""}});
        assert.match(failure.error, /execution.md/);
        assert.equal((await run.archive()).history.at(-1).next, "conduct");
      }
      await result("conduct", undefined, [], trials);
      await result("interpret");
      await result("challenge", "repair-design");
      await run.advance("result-outcome");
    }
    assert.equal((await run.events()).filter(e => e.trial && e.event === "started").length, max);
    assert.equal((await run.archive()).history.filter(step => step.skill === "conduct").length, max);
  });
}

test("clarification and reframing share an allowance across question and feasibility decisions", async t => {
  const workflow = await readJson(path.join(project, "workflows/general-research/12.json"));
  const run = await startRun(t, "general-research", workflow, "Check framing limits.");
  for (const outcome of ["clarify", "reframe", "proceed"]) {
    await run.advance("question", { outcome, files:[artifact("research/question.md", outcome)] });
    await run.advance("question-outcome");
    if (outcome !== "proceed") await run.advance(outcome);
  }
  await run.advance("feasibility", { outcome:"reframe", files:[artifact("research/feasibility.md", "Try again")] });
  const decision = await run.advance("feasibility-outcome");
  assert.equal(decision.visitLimit.used, 2);
  assert.equal(decision.next, "report");
});
