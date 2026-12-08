import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runResearchTrials } from "../parallel-trials.js";

const plan = { trials: [{ id: "baseline", task: "Check the baseline." }, { id: "rival", task: "Test the rival account." }] };
const goal = "Which account fits the evidence?";
const trialRoot = "trials/step-00007";

async function fixture(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "research-trials-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "step-00006", "files", "design.md");
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, "Agreed comparison.\n");
  return { dir, number: 7, goal, plan, evidence: [source] };
}

function workerReply(id, files = []) {
  return { thread: `thread-${id}`, reply: { message: `Findings from ${id}.`, files, nextSkill: "" } };
}

function artifact(name, content, encoding = "utf8") {
  return { path: name, content, encoding };
}

test("research trials overlap and share only their own board notes in distinct workspaces", { timeout: 4000 }, async (t) => {
  const args = await fixture(t);
  const arrived = [];
  let bothRunning;
  const barrier = new Promise((resolve) => { bothRunning = resolve; });
  const controller = new AbortController();
  const result = await runResearchTrials({
    ...args, signal: controller.signal,
    async runWorker(workspace, prompt, signal, trialId) {
      const id = path.basename(path.dirname(workspace));
      const peer = id === "baseline" ? "rival" : "baseline";
      const peerDir = path.join(args.dir, trialRoot, peer);
      const peerNote = path.join(peerDir, "workspace", "board-note.md");
      assert.equal(signal, controller.signal);
      assert.equal(trialId, id);
      assert.equal(workspace, path.join(args.dir, trialRoot, id, "workspace"));
      assert.ok(prompt.includes(args.evidence[0]));
      assert.ok(prompt.includes(goal));
      assert.ok(prompt.includes(plan.trials.find((trial) => trial.id === id).task));
      assert.ok(!prompt.includes(plan.trials.find((trial) => trial.id === peer).task));
      assert.ok(prompt.includes(peerNote));
      assert.ok(prompt.includes(path.join(peerDir, "status.json")));
      assert.equal(JSON.parse(await readFile(path.join(peerDir, "status.json"), "utf8")).status, "running");
      await writeFile(path.join(workspace, "board-note.md"), `Note from ${id}.`);
      arrived.push(id);
      if (arrived.length === 2) bothRunning();
      await barrier;
      assert.equal(await readFile(peerNote, "utf8"), `Note from ${peer}.`);
      return workerReply(id, [artifact("tables/results.bin", "AJ8=", "base64")]);
    },
  });
  assert.equal(new Set(arrived).size, 2);
  assert.deepEqual(result.records, [
    { id: "baseline", status: "completed", thread: "thread-baseline" },
    { id: "rival", status: "completed", thread: "thread-rival" },
  ]);
  for (const id of ["baseline", "rival"]) {
    const prefix = `${trialRoot}/${id}`;
    const root = path.join(args.dir, prefix, "step-00001", "files");
    assert.deepEqual(result.files.filter((file) => file.path.startsWith(prefix + "/")), [
      artifact(`${prefix}/report.md`, `# Trial ${id}\n\nFindings from ${id}.\n`),
      artifact(`${prefix}/board-note.md`, `Note from ${id}.`),
      artifact(`${prefix}/evidence/tables/results.bin`, "AJ8=", "base64"),
    ]);
    assert.ok(result.summary.includes(`${prefix}/report.md → ${path.join(root, "report.md")}`));
    assert.ok(result.summary.includes(`${prefix}/board-note.md → ${path.join(root, "board-note.md")}`));
    assert.ok(result.summary.includes(`${prefix}/evidence/tables/results.bin → ${path.join(root, "tables", "results.bin")}`));
    assert.equal(await readFile(path.join(root, "tables", "results.bin"), "base64"), "AJ8=");
  }
});

test("a retry reuses completed archives and starts failed workers with clean workspaces", async (t) => {
  const args = await fixture(t);
  const invocations = [];
  const runWorker = async (workspace, prompt) => {
    const id = path.basename(path.dirname(workspace));
    invocations.push(id);
    if (id === "rival" && invocations.filter((call) => call === "rival").length === 1) {
      await writeFile(path.join(workspace, "scratch.md"), "unverified intermediate");
      await writeFile(path.join(workspace, "board-note.md"), "First attempt note.");
      throw Object.assign(new Error("Simulation failed to settle."), { thread: "first-rival" });
    }
    if (id === "rival") {
      await assert.rejects(readFile(path.join(workspace, "scratch.md")), { code: "ENOENT" });
      assert.equal(await readFile(path.join(workspace, "board-note.md"), "utf8"), "No findings recorded yet.\n");
      assert.ok(prompt.includes(path.join(args.dir, trialRoot, "baseline", "workspace", "board-note.md")));
    }
    return workerReply(id, [artifact("result.md", `Verified ${id}.`)]);
  };
  const first = await runResearchTrials({ ...args, runWorker });
  assert.equal(invocations.length, 2);
  assert.deepEqual(first.records[1], { id: "rival", status: "failed", thread: "first-rival" });
  assert.ok(first.summary.includes("Simulation failed to settle."));
  assert.ok(first.files.some((file) => file.path.endsWith("/rival/board-note.md") && file.content === "First attempt note."));
  assert.ok(!first.files.some((file) => file.path.includes("/rival/evidence/")));

  const second = await runResearchTrials({ ...args, runWorker });
  assert.equal(invocations.length, 3);
  assert.equal(invocations.at(-1), "rival");
  assert.equal(second.records[1].status, "completed");
  assert.ok(!second.summary.includes("Simulation failed to settle."));
  assert.ok(second.files.some((file) => file.path.endsWith("/rival/evidence/result.md")));
  assert.ok(!second.files.some((file) => file.content.includes("First attempt note")));
  assert.deepEqual(second.files.filter((file) => file.path.includes("/baseline/")),
    first.files.filter((file) => file.path.includes("/baseline/")));
});

test("invalid trial plans and missing evidence fail before workers start", async (t) => {
  const args = await fixture(t);
  let started = 0;
  const runWorker = async () => { started++; };
  const cases = [
    [{ trials: [] }, /between one and three/],
    [{ trials: Array(4).fill(plan.trials[0]) }, /between one and three/],
    [{ trials: [{ id: "../escape", task: "A task" }] }, /unique lowercase slugs/],
    [{ trials: [plan.trials[0], { ...plan.trials[1], id: "baseline" }] }, /unique lowercase slugs/],
    [{ trials: [plan.trials[0], { ...plan.trials[1], task: " CHECK   THE BASELINE. " }] }, /distinct, nonempty/],
    [{ trials: [{ id: "empty", task: "   " }] }, /distinct, nonempty/],
  ];
  for (const [invalidPlan, expected] of cases) {
    await assert.rejects(runResearchTrials({ ...args, plan: invalidPlan, runWorker }), expected);
  }
  await assert.rejects(runResearchTrials({ ...args, evidence: ["relative.csv"], runWorker }), /absolute archived/);
  await assert.rejects(runResearchTrials({ ...args, evidence: [path.join(args.dir, "missing.csv")], runWorker }), { code: "ENOENT" });
  assert.equal(started, 0);
});

test("unsafe or oversized returned files fail their branch without publishing any of its evidence", async (t) => {
  const args = await fixture(t);
  const result = await runResearchTrials({
    ...args,
    async runWorker(workspace) {
      const id = path.basename(path.dirname(workspace));
      return id === "baseline"
        ? workerReply(id, [artifact("result.md", "Was staged."), artifact("../outside.md", "Unsafe path.")])
        : workerReply(id, [artifact("large.md", "x".repeat(4 * 1024 * 1024 + 1))]);
    },
  });
  assert.deepEqual(result.records.map((record) => record.status), ["failed", "failed"]);
  assert.match(result.summary, /invalid artifact filename/);
  assert.match(result.summary, /evidence size limit/);
  assert.deepEqual(result.files.map((file) => file.path), [
    `${trialRoot}/baseline/report.md`, `${trialRoot}/baseline/board-note.md`,
    `${trialRoot}/rival/report.md`, `${trialRoot}/rival/board-note.md`,
  ]);
});

test("infrastructure failures and cancellation propagate to the workflow", async (t) => {
  const args = await fixture(t);
  await assert.rejects(runResearchTrials({
    ...args,
    async runWorker() { throw Object.assign(new Error("Codex could not start."), { category: "launcher" }); },
  }), { category: "launcher" });

  const controller = new AbortController();
  const reason = new Error("Canceled by the caller.");
  await assert.rejects(runResearchTrials({
    ...args, signal: controller.signal,
    async runWorker() { controller.abort(reason); return workerReply("canceled"); },
  }), (error) => error === reason);
});

test("independent trials receive no board or archive paths, including on resume", async (t) => {
  const args = await fixture(t);
  args.plan = { ...plan, shareFindings: false };
  const runWorker = async (workspace, prompt, signal, id) => {
    assert.ok(!prompt.includes(args.dir));
    await assert.rejects(readFile(path.join(workspace, "board-note.md")), { code: "ENOENT" });
    return workerReply(id);
  };
  const first = await runResearchTrials({ ...args, runWorker });
  assert.ok(first.records.every((record) => record.status === "completed"));
  assert.ok(!first.files.some((file) => file.path.endsWith("board-note.md")));
  const cached = await runResearchTrials({ ...args, runWorker: () => assert.fail("ran twice") });
  assert.deepEqual(cached.records, first.records);
  await assert.rejects(runResearchTrials({ ...args, plan, runWorker }), /does not match/);
});

test("named boards keep separate worker notes and carry prior posts into fresh workers", async (t) => {
  const args = await fixture(t);
  const boards = [{id:"methods",name:"Methods",context:"Earlier method"}, {id:"results",name:"Results",context:"Earlier result"}];
  const batch = await runResearchTrials({...args, boards, plan:{...plan,shareFindings:false},
    async runWorker(workspace,prompt,signal,id) {
      assert.ok(prompt.includes("Earlier method") && prompt.includes("Earlier result"));
      assert.ok(!prompt.includes("board-note.md"));
      for (const b of boards) {
        const sibling = id === "baseline" ? "rival" : "baseline";
        const peer = path.join(args.dir,trialRoot,sibling,"workspace","board-post-" + b.id + ".md");
        assert.ok(prompt.includes(peer));
        await readFile(peer);
        await writeFile(path.join(workspace,"board-post-" + b.id + ".md"),id + " on " + b.name);
      }
      return workerReply(id);
    }});
  assert.deepEqual(batch.files.filter(f=>f.path.includes("/board-posts/")).map(f=>f.content),
    ["baseline on Methods","baseline on Results","rival on Methods","rival on Results"]);
});

test("a failed trial preserves its posted note on the named board", async t => {
  const args = await fixture(t);
  const result = await runResearchTrials({...args, boards:[{id:"checks",name:"Checks",context:""}],
    async runWorker(workspace,prompt,signal,id) {
      await writeFile(path.join(workspace,"board-post-checks.md"),"Partial observation from "+id);
      if (id==="baseline") throw Error("Incomplete model fit");
      return workerReply(id);
    }});
  assert.equal(result.records[0].status,"failed");
  assert.equal(result.files.find(f=>f.path.endsWith("/baseline/board-posts/checks.md")).content,"Partial observation from baseline");
});

test("workers receive their assigned outputs and disconnected workers get no peer recipients", async t => {
  const args = await fixture(t);
  const trials = plan.trials.map(trial => ({ ...trial, requiredFiles: ["result.txt"] }));
  const results = await runResearchTrials({ ...args, boards: [], plan: { trials }, coordinator: "Run trials",
    async runWorker(workspace, prompt, signal, id) {
      assert.match(prompt, /returns evidence to: Run trials/);
      assert.match(prompt, /Peer agents reachable through a board: none/);
      assert.match(prompt, /Declared evidence files: result.txt/);
      return workerReply(id, id === trials[0].id ? [artifact("result.txt", "checked")] : []);
    },
  });
  assert.deepEqual(results.records.map(r => r.status), ["completed", "failed"]);
  assert.match(results.summary, /Missing required trial files: result.txt/);
});

test("parallel assignments can select different archived input versions without using a board", async t => {
  const args = await fixture(t);
  const data = path.join(path.dirname(args.evidence[0]), "data.csv");
  await writeFile(data, "3,4");
  const evidence = [...args.evidence, data];
  const trials = plan.trials.map((trial, i) => ({...trial, inputFiles:[path.basename(evidence[i])]}));
  const run = options => runResearchTrials({...args, boards:[], plan:{trials}, evidence, ...options});
  const result = await run({async runWorker(workspace, prompt, signal, id) {
    const index = trials.findIndex(trial => trial.id === id);
    assert.ok(prompt.includes(evidence[index]));
    assert.ok(!prompt.includes(evidence[1 - index]));
    return workerReply(id);
  }});
  assert.deepEqual(result.records.map(trial => trial.status), ["completed","completed"]);
  const manifest = JSON.parse(await readFile(path.join(args.dir,"trials","step-00007","connections.json"),"utf8"));
  assert.deepEqual(manifest.workers.map(worker => worker.inputs), evidence.map(file => [file]));
  await assert.rejects(run({plan:{trials:[{...trials[0],inputFiles:["absent.csv"]}]},
    runWorker() {assert.fail("unexpected worker");}}), /missing: absent.csv/);
});
