import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { sessionSkill } from "../public/provider-config.js";

const project = fileURLToPath(new URL("../", import.meta.url));

test("installed skills run after the initial prompt in the same Codex session", { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "skill-arcade-test-"));
  const cli = path.join(dir, "fake-codex.cjs");
  const log = path.join(dir, "turns.jsonl");
  const transcript = path.join(dir, "transcript.jsonl");
  const audit = path.join(dir, "fake-audit.py");
  const installed = path.join(dir, "installed", "rb-example", "SKILL.md");
  const disabled = path.join(dir, "installed", "rb-disabled", "SKILL.md");
  let server;
  t.after(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill();
      await once(server, "close");
    }
    await rm(dir, { recursive: true, force: true });
  });
  await Promise.all([
    ...["server.js", "skill-catalog.js", "prompt-records.js", "sessions.js", "workflows.js", "local-model.js", "audit-outcome.js", "browser-preflight.js", "isolated-tests.js", "package.json", "step-schema.json", "public", "skills"].map(
      (name) => cp(path.join(project, name), path.join(dir, name), { recursive: true }),
    ),
    symlink(path.join(project, "node_modules"), path.join(dir, "node_modules")),
    cp(path.join(project, "skills/build/SKILL.md"), installed),
    cp(path.join(project, "skills/build/SKILL.md"), disabled),
  ]);
  await writeFile(audit, `import json, sys
from pathlib import Path
assert sys.argv[1] == 'status' and sys.argv[2] == '--state-dir' and sys.argv[4] == '--require-verified'
state = json.loads((Path(sys.argv[3]) / 'state.json').read_text())
if state.get('stale'):
    sys.exit(2)
print(json.dumps(state))
sys.exit(0 if state['status'] == 'verified_local' else 1)
`);
  await writeFile(cli, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
const thread = 'b6eb32c2-79aa-4053-b614-91bd168170f3';
if (args[0] === 'sandbox') {
  if (!args.includes('sandbox_workspace_write.network_access=false') || !args.includes('--headless')) process.exit(2);
  fs.appendFileSync(process.env.ARCADE_TEST_LOG, JSON.stringify({preflight:true, args}) + '\\n');
  console.log('<html><body><p>skill-graph-browser-ready</p></body></html>');
} else if (args[0] === 'app-server') {
  readline.createInterface({input: process.stdin}).on('line', line => {
    const {id, method, params} = JSON.parse(line);
    if (method === 'initialize') console.log(JSON.stringify({id, result: {}}));
    if (method === 'config/read') console.log(JSON.stringify({id, result: {config: {model: 'test-default', model_reasoning_effort: 'medium'}}}));
    if (method === 'thread/read') console.log(JSON.stringify({id, result: {thread: {path: process.env.ARCADE_TEST_TRANSCRIPT}}}));
    if (method === 'skills/list') console.log(JSON.stringify({id, result: {data: [{
      cwd: params.cwds[0], skills: [
        {name: 'rb-example', path: process.env.ARCADE_TEST_SKILL, description: 'Example', enabled: true},
        {name: 'rb-disabled', path: process.env.ARCADE_TEST_DISABLED, enabled: false},
      ],
    }]}}));
  });
} else {
  const prompt = fs.readFileSync(0, 'utf8');
  fs.appendFileSync(process.env.ARCADE_TEST_LOG, JSON.stringify({prompt, args, cwd: process.cwd()}) + '\\n');
  const turn = require('node:crypto').randomUUID();
  const append = (entry) => fs.appendFileSync(process.env.ARCADE_TEST_TRANSCRIPT, JSON.stringify(entry) + '\\n');
  const user = (text) => append({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}});
  append({type:'event_msg',payload:{type:'task_started',turn_id:turn}});
  user(prompt);
  const linked = prompt.includes('Use [$rb-example]');
  if (linked) {
    user('<skill>\\n<name>rb-example</name>\\n<path>' + process.env.ARCADE_TEST_SKILL + '</path>\\nExpanded by Codex.\\n</skill>');
  }
  console.log(JSON.stringify({type: 'thread.started', thread_id: thread}));
  if (prompt.includes('Simulate one policy rejection') && !fs.existsSync('.policy-attempt')) {
    fs.writeFileSync('.policy-attempt', '');
    console.log(JSON.stringify({type: 'turn.failed', error: {message: 'Invalid prompt: your prompt was flagged as potentially violating our usage policy.'}}));
    process.exit(1);
  }
  const output = args[args.indexOf('--output-last-message') + 1];
  if (prompt.includes('Simulate a repeated test blocker')) {
    const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
    if (!schema.required.includes('blocker')) process.exit(2);
    fs.writeFileSync(output, JSON.stringify({message: 'A required check is failing.', files: [], nextSkill: 'repair', blocker: 'required_check_failed'}));
    process.exit();
  }
  const outcome = prompt.match(/Step directions: Simulate outcome ([a-z_]+)/)?.[1];
  if (outcome && outcome !== 'omit') {
    const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
    if (!schema.required.includes('outcome') || schema.properties.outcome.enum.length !== 3) process.exit(2);
    fs.writeFileSync(output, JSON.stringify({message: 'Approved appears in the notes, but route on the structured result.', files: [], nextSkill: '', outcome}));
    process.exit();
  }
  fs.writeFileSync(output, JSON.stringify(linked
    ? {message: 'Earlier Codex result', files: [{path:'handoff.txt', encoding:'utf8', content:'Earlier Codex file contents'}], nextSkill:'plain'}
    : {message: 'OK', files: [], nextSkill: ''}));
}
`, { mode: 0o700 });
  server = spawn(process.execPath, ["server.js"], {
    cwd: dir,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      CODEX_BIN: cli,
      SKILL_GRAPH_AUDIT_SCRIPT: audit,
      SKILL_GRAPH_CHROME_BIN: process.execPath,
      ARCADE_TEST_SKILL: installed,
      ARCADE_TEST_DISABLED: disabled,
      ARCADE_TEST_LOG: log,
      ARCADE_TEST_TRANSCRIPT: transcript,
    },
  });
  let errors = "";
  server.stderr.on("data", (chunk) => { errors += chunk; });
  const lines = createInterface({ input: server.stdout });
  const ready = await Promise.race([
    once(lines, "line").then(([line]) => line),
    once(server, "close").then(() => { throw Error(errors || "Skill-graph exited before startup."); }),
  ]);
  const base = "http://127.0.0.1:" + ready.match(/\d+$/)[0];
  const post = (endpoint, body, method = "POST") => fetch(base + endpoint, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const catalog = await fetch(base + "/api/installed-skills").then((r) => r.json());
  assert.deepEqual(catalog, [{ name: "rb-example", description: "Example", path: installed }]);
  const skillSource = (file) => fetch(base + "/api/installed-skills/source?" + new URLSearchParams({ path: file }));
  const originalSource = await readFile(installed, "utf8");
  assert.deepEqual(await skillSource(installed).then((response) => response.json()), { text: originalSource });
  const revisedSource = originalSource + "\nNew instructions on disk.\n";
  await writeFile(installed, revisedSource);
  assert.deepEqual(await skillSource(installed).then((response) => response.json()), { text: revisedSource });
  await writeFile(installed, originalSource);
  for (const unreadable of [disabled, path.join(dir, "skills", "build", "SKILL.md")]) {
    assert.equal((await skillSource(unreadable)).status, 404);
  }
  assert.equal((await fetch(base + "/api/installed-skills/source")).status, 400);
  const linked = { id: "linked", name: "Example", skillPath: installed, prompt: "Apply the example", provider: "codex" };
  const plain = { id: "plain", name: "Review", system: "Review the outcome", prompt: "Check the result", provider: "codex" };
  const repair = { ...plain, id: "repair", name: "Repair" };
  const flow = {
    goal: "Use my initial context for all of the steps.",
    entry: linked.id,
    skills: [linked, plain, repair],
    edges: [[linked.id, plain.id, "Ready for review"], [linked.id, repair.id, "Needs a fix"]],
    max: 1000,
  };
  const excessive = await post("/api/sessions", { ...flow, max: 1001 });
  assert.equal(excessive.status, 400);
  for (const skill of [{ ...linked, skillPath: disabled }, { ...linked, provider: "local" }]) {
    const invalid = await post("/api/sessions", { ...flow, skills: [skill, plain, repair] });
    assert.equal(invalid.status, 400);
  }
  const savedWorkflow = await post("/api/workflows", {
    name: "Reusable review flow",
    flow: { ...flow, goal: "A previous task", initialPrompt: { x: 0.15, y: 0.2 } },
  });
  assert.equal(savedWorkflow.status, 201);
  const { id: workflowId } = await savedWorkflow.json();
  const catalogResponse = await fetch(base + "/api/workflows").then((r) => r.json());
  assert.deepEqual(catalogResponse.workflows, [{ id: workflowId, name: "Reusable review flow", revision: 1 }]);
  const reopened = await fetch(base + "/api/workflows/" + workflowId).then((r) => r.json());
  assert.equal(reopened.flow.goal, undefined);
  assert.deepEqual(reopened.flow.skills, flow.skills);
  assert.deepEqual(reopened.flow.edges, flow.edges);
  assert.deepEqual(reopened.flow.initialPrompt, { x: 0.15, y: 0.2 });
  const firstRevision = path.join(dir, "workflows", workflowId + ".json");
  const initialBytes = await readFile(firstRevision, "utf8");
  assert.deepEqual(reopened, JSON.parse(initialBytes));
  const changed = { name: "Updated review flow", revision: 1, flow: { ...reopened.flow, max: 50 } };
  const updates = await Promise.all([
    post("/api/workflows/" + workflowId, changed, "PUT"),
    post("/api/workflows/" + workflowId, changed, "PUT"),
  ]);
  assert.deepEqual(updates.map((response) => response.status).sort(), [200, 409]);
  assert.equal(await readFile(firstRevision, "utf8"), initialBytes);
  const updated = await fetch(base + "/api/workflows/" + workflowId).then((r) => r.json());
  assert.deepEqual(updated, { name: changed.name, flow: changed.flow, revision: 2 });
  const copy = await post("/api/workflows", { name: "Review copy", flow: updated.flow });
  assert.equal(copy.status, 201);
  const copyId = (await copy.json()).id;
  assert.notEqual(copyId, workflowId);
  const savedCopy = await fetch(base + "/api/workflows/" + copyId).then((r) => r.json());
  assert.deepEqual(savedCopy, { name: "Review copy", flow: updated.flow, revision: 1 });
  const draft = await post("/api/workflows", { name: "Empty draft", flow: { skills: [], edges: [], entry: null, max: 50 } });
  assert.equal(draft.status, 201);
  assert.equal((await post("/api/sessions", { skills: [], edges: [], entry: null, max: 50, goal: "A prompt" })).status, 400);
  assert.equal((await post("/api/sessions", reopened.flow)).status, 400);
  const created = await post("/api/sessions", { ...reopened.flow, goal: flow.goal });
  assert.equal(created.status, 201);
  const { id, runtimes } = await created.json();
  assert.deepEqual(runtimes[0], { provider: "codex", model: "test-default", reasoningEffort: "medium" });
  const first = await post("/api/step", { session: id, expectedStep: 0 }).then((r) => r.json());
  const checkpoint = await fetch(base + "/api/sessions/" + id).then((r) => r.json());
  assert.equal(checkpoint.flow.max, 1000);
  assert.deepEqual(checkpoint.history, [first]);
  const last = await post("/api/step", { session: id, expectedStep: 1 }).then((r) => r.json());
  assert.equal(first.next, plain.id);
  assert.equal(last.next, null);
  assert.equal(first.thread, last.thread);
  const [initial, skill, review, ...extraTurns] = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(extraTurns, []);
  assert.ok(initial.prompt.includes(flow.goal));
  assert.ok(!initial.args.includes("resume"));
  assert.ok(skill.prompt.includes(`[$rb-example](${installed})`));
  assert.match(skill.prompt, /Allowed routes:.*Ready for review.*Needs a fix/);
  assert.match(review.prompt, /Step directions: Check the result/);
  assert.match(review.prompt, /Leave nextSkill empty/);
  assert.ok(!review.prompt.includes(flow.goal));
  assert.doesNotMatch(review.prompt, /Earlier Codex result|Earlier Codex file contents|Prior steps|Latest session files|Creative approach/);
  assert.ok(skill.args.includes(first.thread));
  assert.ok(review.args.includes(first.thread));
  assert.equal(initial.cwd, skill.cwd);
  assert.equal(review.cwd, skill.cwd);
  assert.equal(skill.args[skill.args.indexOf("--sandbox") + 1], "workspace-write");
  const prompts = (session, number) => fetch(base + `/api/sessions/${session}/prompts/${number}`).then((response) => response.json());
  const opening = (await prompts(id, 0)).prompts[0];
  assert.equal(opening.messages[0].content, initial.prompt);
  const recordedSkill = (await prompts(id, 1)).prompts[0];
  assert.equal(recordedSkill.messages[0].content, skill.prompt);
  assert.match(recordedSkill.messages[0].content, /Step directions: Apply the example/);
  assert.deepEqual(recordedSkill.invokedSkills, [`<skill>\n<name>rb-example</name>\n<path>${installed}</path>\nExpanded by Codex.\n</skill>`]);
  assert.equal(recordedSkill.skillFile, undefined);
  assert.equal((await prompts(id, 2)).prompts[0].messages[0].content, review.prompt);
  const zip = Buffer.from(await (await fetch(base + `/api/sessions/${id}.zip`)).arrayBuffer());
  assert.ok(zip.includes(Buffer.from(`${id}/prompts/1/`)));

  const { id: modeRun } = await post("/api/sessions", flow).then((response) => response.json());
  const runFolder = path.join(dir, "sessions", modeRun);
  const workFolder = path.join(runFolder, "workspace");
  await mkdir(workFolder);
  const { saveStep } = await import(pathToFileURL(path.join(dir, "sessions.js")).href);
  const build = (number, outputs) => saveStep(runFolder, { number, name: "Build", message: "Saved files" }, {
    files: Object.entries(outputs).map(([path, content]) => ({ path, content, encoding: "utf8" })),
  });
  const writeExecutable = async (file, contents, mode) => {
    await writeFile(file, contents);
    await chmod(file, mode);
  };
  const tool = path.join(workFolder, "tool");
  await writeExecutable(tool, "first", 0o751);
  await writeExecutable(path.join(workFolder, "different"), "new!", 0o755);
  const outside = path.join(dir, "outside-executable");
  await writeExecutable(outside, "same", 0o755);
  await symlink(outside, path.join(workFolder, "alias"));
  await build(1, { tool: "first", different: "old!", alias: "same", plain: "text" });
  assert.equal((await stat(path.join(runFolder, "step-00001/files/tool"))).mode & 0o111, 0o111);
  await writeExecutable(tool, "second", 0o700);
  await build(2, { tool: "second" });
  await build(3, { legacy: "saved", "legacy-different": "saved" });
  const legacyRecord = path.join(runFolder, "step-00003/step.json");
  const legacy = JSON.parse(await readFile(legacyRecord, "utf8"));
  delete legacy.fileExecuteBits;
  await writeFile(legacyRecord, JSON.stringify(legacy));
  await writeExecutable(path.join(workFolder, "legacy"), "saved", 0o755);
  await writeExecutable(path.join(workFolder, "legacy-different"), "other", 0o755);
  await writeExecutable(path.join(workFolder, "plain"), "text", 0o755);

  const download = await fetch(base + `/api/sessions/${modeRun}.zip`);
  assert.equal(download.status, 200);
  const modeZip = Buffer.from(await download.arrayBuffer());
  const modes = JSON.parse(execFileSync("python3", ["-c", `
import io, json, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    print(json.dumps({item.filename: (item.external_attr >> 16) & 0o111 for item in archive.infolist()}))
`], { input: modeZip, encoding: "utf8" }));
  assert.equal(modes[`${modeRun}/step-00001/files/tool`], 0o111);
  assert.equal(modes[`${modeRun}/step-00002/files/tool`], 0o100);
  assert.equal(modes[`${modeRun}/output/tool`], 0o100);
  assert.equal(modes[`${modeRun}/output/different`], 0);
  assert.equal(modes[`${modeRun}/output/alias`], 0);
  assert.equal(modes[`${modeRun}/output/plain`], 0);
  assert.equal(modes[`${modeRun}/step-00003/files/legacy`], 0o111);
  assert.equal(modes[`${modeRun}/output/legacy`], 0o111);
  assert.equal(modes[`${modeRun}/output/legacy-different`], 0);
  const saved = JSON.parse(await readFile(path.join(dir, "sessions", id, "workflow.json"), "utf8"));
  assert.equal(saved.skills[0].skillPath, installed);
  assert.equal(saved.skills[0].system, undefined);

  const sentMessages = [];
  const local = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString());
    sentMessages.push(request.messages);
    res.writeHead(sentMessages.length === 1 ? 500 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      message: "Local-only result",
      files: [{ path: "local.txt", encoding: "utf8", content: "Local-only file contents" }],
      nextSkill: "",
      ...(request.response_format?.json_schema.schema.properties.outcome && { outcome: "blocked" }),
    }) } }] }));
  });
  local.listen(0, "127.0.0.1");
  t.after(() => local.close());
  await once(local, "listening");
  const localSkill = { ...plain, id: "local", name: "Local", provider: "local", localAddress: `http://127.0.0.1:${local.address().port}`, localModel: "fake" };
  const localSession = await post("/api/sessions", { ...flow, skills: [localSkill], entry: localSkill.id, edges: [] }).then((response) => response.json());
  const input = { session: localSession.id, expectedStep: 0 };
  assert.equal((await post("/api/step", input)).status, 500);
  assert.equal((await post("/api/step", input)).status, 200);
  const localPrompts = (await prompts(localSession.id, 1)).prompts;
  assert.deepEqual(localPrompts.map((item) => item.messages), sentMessages);
  assert.equal(localPrompts[0].provider, "local");

  const mixed = await post("/api/sessions", {
    ...flow,
    skills: [linked, localSkill, plain, repair],
    edges: [[linked.id, localSkill.id, ""], [localSkill.id, plain.id, ""], [plain.id, repair.id, ""]],
  }).then((response) => response.json());
  for (let expectedStep = 0; expectedStep < 4; expectedStep++) {
    assert.equal((await post("/api/step", { session: mixed.id, expectedStep })).status, 200);
  }
  assert.match(sentMessages[2][1].content, /Earlier Codex result/);
  assert.match(sentMessages[2][1].content, /Earlier Codex file contents/);
  const handoff = (await prompts(mixed.id, 3)).prompts[0].messages[0].content;
  assert.match(handoff, /Handoff from local model steps: .*Local-only result/);
  assert.match(handoff, /Files from the local model handoff: .*Local-only file contents/);
  assert.doesNotMatch(handoff, /Earlier Codex result|Earlier Codex file contents/);
  const resumed = (await prompts(mixed.id, 4)).prompts[0].messages[0].content;
  assert.doesNotMatch(resumed, /Local-only|Earlier Codex|Handoff from local model steps/);

  const localCodex = { provider: "codex-local", codexLocalProvider: "ollama", codexLocalModel: "qwen3:30b" };
  const localLinked = sessionSkill(linked, localCodex);
  const localReview = sessionSkill(plain, localCodex);
  assert.equal(localLinked.skillPath, installed);
  assert.equal(localLinked.provider, "codex-local");
  assert.equal(sessionSkill(linked, { provider: "local" }).provider, "codex");
  const localFlow = { ...flow, max: 2, skills: [localLinked, localReview], edges: [[linked.id, plain.id, ""]] };
  for (const invalid of [plain, { ...localReview, codexLocalProvider: "other" }, { ...localReview, codexLocalModel: "" }]) {
    assert.equal((await post("/api/sessions", { ...localFlow, skills: [localLinked, invalid] })).status, 400);
  }
  const localCodexRun = await post("/api/sessions", localFlow).then((response) => response.json());
  const localFirst = await post("/api/step", { session: localCodexRun.id, expectedStep: 0 }).then((response) => response.json());
  const localSecond = await post("/api/step", { session: localCodexRun.id, expectedStep: 1 }).then((response) => response.json());
  assert.equal(localFirst.next, plain.id);
  assert.equal(localSecond.next, null);
  assert.equal(localFirst.thread, localSecond.thread);
  const localTurns = (await readFile(log, "utf8")).trim().split("\n").slice(-3).map(JSON.parse);
  for (const turn of localTurns) {
    assert.deepEqual(turn.args.slice(0, 4), ["exec", "--oss", "--local-provider", "ollama"]);
    assert.deepEqual(turn.args.slice(4, 8), ["--disable", "apps", "--disable", "plugins"]);
    assert.equal(turn.args[turn.args.indexOf("-m") + 1], "qwen3:30b");
  }
  assert.ok(localTurns[0].args.includes("--output-schema"));
  assert.ok(!localTurns[1].args.includes("--output-schema"));
  assert.match(localTurns[1].prompt, /Return exactly one JSON object matching this schema/);
  assert.ok(localTurns[2].args.includes("--output-schema"));
  assert.ok(!localTurns[0].args.includes("resume"));
  assert.ok(localTurns.slice(1).every((turn) => turn.args.includes("resume") && turn.args.includes(localFirst.thread)));
  for (const number of [0, 1, 2]) {
    const captured = (await prompts(localCodexRun.id, number)).prompts[0];
    assert.equal(captured.provider, "codex-local");
    assert.equal(captured.codexLocalModel, "qwen3:30b");
  }
  const localReviewPrompt = (await prompts(localCodexRun.id, 2)).prompts[0].messages[0].content;
  assert.doesNotMatch(localReviewPrompt, /Earlier Codex result|Earlier Codex file contents|Handoff from local model steps/);

  const steering = { id: "steering", name: "Prompt message", kind: "prompt-message", prompt: "Keep the original title.\nUse plain English." };
  const followup = { ...steering, id: "followup", name: "Prompt message 2", prompt: "Add a one-line summary." };
  const steeringFlow = {
    ...flow,
    skills: [linked, steering, followup, plain, repair],
    edges: [[linked.id, steering.id, ""], [steering.id, followup.id, ""], [followup.id, plain.id, ""], [plain.id, repair.id, ""]],
  };
  const steeringDraft = await post("/api/workflows", { name: "Steered workflow", flow: steeringFlow });
  assert.equal(steeringDraft.status, 201);
  const { id: steeringId } = await steeringDraft.json();
  const storedSteering = (await fetch(base + "/api/workflows/" + steeringId).then((response) => response.json())).flow;
  assert.deepEqual(storedSteering.skills, steeringFlow.skills);
  assert.deepEqual(storedSteering.edges, steeringFlow.edges);
  const branching = { ...steeringFlow, edges: [...steeringFlow.edges, [steering.id, plain.id, ""]] };
  const invalidBranch = await post("/api/sessions", branching);
  assert.equal(invalidBranch.status, 400);
  assert.match((await invalidBranch.json()).error, /one outgoing/i);

  const steered = await post("/api/sessions", { ...storedSteering, goal: flow.goal }).then((response) => response.json());
  async function advance(session, expectedStep) {
    const response = await post("/api/step", { session, expectedStep });
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    return result;
  }
  const producer = await advance(steered.id, 0);
  const callsBeforeMessages = await readFile(log, "utf8");
  const messageStep = await advance(steered.id, 1);
  const consecutive = await advance(steered.id, 2);
  const combined = [producer.message, steering.prompt, followup.prompt].join("\n\n");
  assert.equal(messageStep.message, producer.message + "\n\n" + steering.prompt);
  assert.equal(consecutive.message, combined);
  assert.deepEqual(consecutive.files, []);
  assert.equal(consecutive.thread, producer.thread);
  assert.equal(await readFile(log, "utf8"), callsBeforeMessages);
  assert.deepEqual((await prompts(steered.id, 3)).prompts, []);
  assert.equal((await advance(steered.id, 3)).thread, producer.thread);
  const delivered = (await prompts(steered.id, 4)).prompts[0].messages[0].content;
  assert.ok(delivered.endsWith(combined));
  assert.match(delivered, /Step directions: Check the result/);
  assert.doesNotMatch(delivered, /Earlier Codex file contents|Handoff from local model steps/);
  await advance(steered.id, 4);
  assert.doesNotMatch((await prompts(steered.id, 5)).prompts[0].messages[0].content, /Add a one-line summary/);

  const entryMessage = { ...steering, prompt: "" };
  const localSteered = await post("/api/sessions", {
    ...flow,
    skills: [entryMessage, followup, localSkill],
    entry: entryMessage.id,
    edges: [[entryMessage.id, followup.id, ""], [followup.id, localSkill.id, ""]],
  }).then((response) => response.json());
  assert.equal((await advance(localSteered.id, 0)).message, flow.goal);
  const openingWithMessage = await advance(localSteered.id, 1);
  assert.equal(openingWithMessage.thread, null);
  assert.equal(openingWithMessage.message, flow.goal + "\n\n" + followup.prompt);
  await advance(localSteered.id, 2);
  const localSteeredPrompt = sentMessages.at(-1)[1].content;
  assert.ok(localSteeredPrompt.endsWith(openingWithMessage.message));
  assert.equal(localSteeredPrompt.split(flow.goal).length, 2);

  const mixedSteered = await post("/api/sessions", {
    ...flow,
    skills: [localSkill, steering, plain],
    entry: localSkill.id,
    edges: [[localSkill.id, steering.id, ""], [steering.id, plain.id, ""]],
  }).then((response) => response.json());
  const localProducer = await advance(mixedSteered.id, 0);
  await advance(mixedSteered.id, 1);
  await advance(mixedSteered.id, 2);
  const mixedSteeredPrompt = (await prompts(mixedSteered.id, 3)).prompts[0].messages[0].content;
  assert.ok(mixedSteeredPrompt.endsWith(localProducer.message + "\n\n" + steering.prompt));
  assert.equal(mixedSteeredPrompt.split(localProducer.message).length, 2);
  assert.match(mixedSteeredPrompt, /Files from the local model handoff: .*Local-only file contents/);

  const branch = { id: "condition", kind: "if", name: "If", prompt: "", auditFolder: "test-evidence/assessment" };
  const branchFlow = {
    ...flow,
    skills: [linked, branch, plain, repair],
    edges: [[linked.id, branch.id, ""], [branch.id, plain.id, "pass"], [branch.id, repair.id, "fail"]],
  };
  const invalidBranchPath = { ...branchFlow, skills: [linked, { ...branch, auditFolder: "../outside" }, plain, repair] };
  assert.equal((await post("/api/sessions", invalidBranchPath)).status, 400);
  const duplicateOutcome = { ...branchFlow, edges: branchFlow.edges.map(([from, to, outcome]) => [from, to, outcome === "fail" ? "pass" : outcome]) };
  assert.equal((await post("/api/sessions", duplicateOutcome)).status, 400);
  assert.equal((await post("/api/workflows", { name: "Verified branches", flow: branchFlow })).status, 201);

  async function startBranch(definition = branchFlow) {
    const response = await post("/api/sessions", definition);
    assert.equal(response.status, 201);
    const { id } = await response.json();
    const started = await advance(id, 0);
    const workspace = await realpath(path.join(dir, "sessions", id, "workspace"));
    const evidence = path.join(workspace, branch.auditFolder);
    await mkdir(evidence, { recursive: true });
    return { id, workspace, evidence, thread: started.thread };
  }
  function auditState({ workspace, evidence }, status, outcome, exit, extra) {
    return writeFile(path.join(evidence, "state.json"), JSON.stringify({
      project: workspace,
      status,
      rounds: [{ number: 1, finished: 1, checks: [{ id: "project-tests", outcome, exit_code: exit }],
        ...(status === "verified_local" && { review: { decision: "approve" } }) }],
      ...extra,
    }));
  }
  const passing = await startBranch();
  const callsBeforeIf = await readFile(log, "utf8");
  const missing = await post("/api/step", { session: passing.id, expectedStep: 1 });
  assert.equal(missing.status, 409);
  assert.match((await missing.json()).error, /Could not read audit evidence/);
  await auditState(passing, "awaiting_review", "passed", 0);
  assert.equal((await post("/api/step", { session: passing.id, expectedStep: 1 })).status, 409);
  await auditState(passing, "verified_local", "passed", 0, { stale: true });
  assert.equal((await post("/api/step", { session: passing.id, expectedStep: 1 })).status, 409);
  await auditState(passing, "verified_local", "passed", 0);
  const approved = await advance(passing.id, 1);
  assert.equal(approved.next, plain.id);
  assert.equal(approved.thread, passing.thread);
  assert.match(approved.message, /project-tests · passed \(exit 0\)[\s\S]*Audit review · approve[\s\S]*Pass → Review/);
  assert.equal(await readFile(log, "utf8"), callsBeforeIf);
  assert.deepEqual((await prompts(passing.id, 2)).prompts, []);
  await advance(passing.id, 2);
  assert.match((await prompts(passing.id, 3)).prompts[0].messages[0].content, /Test route decision:[\s\S]*Pass → Review/);

  const failing = await startBranch();
  await auditState(failing, "needs_repair", "failed", 1);
  const rejected = await advance(failing.id, 1);
  assert.equal(rejected.next, repair.id);
  assert.equal(rejected.thread, failing.thread);
  assert.match(rejected.message, /project-tests · failed \(exit 1\)[\s\S]*Fail → Repair/);
  assert.equal((await advance(failing.id, 2)).skill, repair.id);

  const withRetries = (retryLimit) => ({
    ...branchFlow,
    skills: [linked, { ...branch, retryLimit }, plain, repair],
    edges: [...branchFlow.edges, [repair.id, linked.id, ""]],
  });
  for (const limit of [-1, 1.5, 1001, "2"]) {
    const response = await post("/api/sessions", withRetries(limit));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /retry limit/i);
  }
  const retryFlow = withRetries(1);
  const retryDraft = await post("/api/workflows", { name: "Repair loop", flow: retryFlow });
  assert.equal(retryDraft.status, 201);
  const { id: retryWorkflow } = await retryDraft.json();
  const { flow: savedRetry } = await fetch(base + "/api/workflows/" + retryWorkflow).then((response) => response.json());
  assert.equal(savedRetry.skills.find(({ id }) => id === branch.id).retryLimit, 1);

  for (const repairWorks of [true, false]) {
    const run = await startBranch(retryFlow);
    await auditState(run, "needs_repair", "failed", 1);
    const firstDecision = await advance(run.id, 1);
    assert.equal(firstDecision.next, repair.id);
    assert.match(firstDecision.message, /Repair attempt 1 of 1/);
    assert.equal((await advance(run.id, 2)).next, linked.id);
    assert.equal((await advance(run.id, 3)).next, branch.id);
    const repeated = await post("/api/step", { session: run.id, expectedStep: 4 });
    assert.equal(repeated.status, 409);
    assert.match((await repeated.json()).error, /new audit round/);

    const state = JSON.parse(await readFile(path.join(run.evidence, "state.json"), "utf8"));
    const firstRound = state.rounds[0];
    const secondRound = { ...firstRound, number: 2 };
    if (repairWorks) {
      state.status = "verified_local";
      secondRound.checks = [{ id: "project-tests", outcome: "passed", exit_code: 0 }];
      secondRound.review = { decision: "approve" };
    }
    await auditState(run, state.status, "failed", 1, { rounds: [firstRound, secondRound] });
    const secondDecision = await advance(run.id, 4);
    assert.equal(secondDecision.thread, run.thread);
    if (repairWorks) {
      assert.equal(secondDecision.next, plain.id);
      assert.equal((await advance(run.id, 5)).skill, plain.id);
    } else {
      assert.equal(secondDecision.next, null);
      assert.equal(secondDecision.stopReason, "Retry limit reached");
      assert.match(secondDecision.message, /Retry limit reached/);
      assert.equal((await post("/api/step", { session: run.id, expectedStep: 5 })).status, 409);
    }
  }

  const noRetries = await startBranch(withRetries(0));
  await auditState(noRetries, "needs_repair", "failed", 1);
  assert.equal((await advance(noRetries.id, 1)).stopReason, "Retry limit reached");

  const noRounds = await startBranch(retryFlow);
  await auditState(noRounds, "exhausted", "failed", 1);
  assert.equal((await advance(noRounds.id, 1)).stopReason, "Audit round limit reached");

  const outcomeIf = { id: "review-outcome", kind: "if", name: "Review outcome", outcomeSource: "skill", prompt: "" };
  const report = { ...plain, id: "blocked", name: "Report blocker" };
  const reviewRoutes = [[outcomeIf.id, plain.id, "approved"], [outcomeIf.id, repair.id, "needs_changes"], [outcomeIf.id, report.id, "blocked"]];
  const reviewFlow = {
    ...flow,
    skills: [linked, outcomeIf, plain, repair, report],
    edges: [[linked.id, outcomeIf.id, ""], ...reviewRoutes],
  };
  const workflow = await post("/api/workflows", { name: "Review outcomes", flow: reviewFlow });
  assert.equal(workflow.status, 201);
  const { id: reviewWorkflow } = await workflow.json();
  const reopenedReview = await fetch(base + "/api/workflows/" + reviewWorkflow).then((response) => response.json());
  assert.deepEqual(reopenedReview.flow.edges, reviewFlow.edges);
  assert.equal(reopenedReview.flow.skills[1].outcomeSource, "skill");

  for (const invalid of ["", "Approved", "approved"]) {
    const edges = [[linked.id, outcomeIf.id, ""], ...reviewRoutes.slice(0, 2), [outcomeIf.id, report.id, invalid]];
    assert.equal((await post("/api/sessions", { ...reviewFlow, edges })).status, 400);
  }
  for (const [outcome, destination] of [["approved", plain], ["needs_changes", repair], ["blocked", report], ["unknown", null], ["omit", null]]) {
    const reviewer = { ...linked, prompt: "Simulate outcome " + outcome };
    const definition = { ...reviewFlow, skills: [reviewer, ...reviewFlow.skills.slice(1)] };
    const throughPrompt = outcome === "needs_changes";
    if (throughPrompt) {
      definition.skills.push(steering);
      definition.edges = [[linked.id, steering.id, ""], [steering.id, outcomeIf.id, ""], ...reviewRoutes];
    }
    const response = await post("/api/sessions", definition);
    assert.equal(response.status, 201);
    const { id } = await response.json();
    const produced = await advance(id, 0);
    const prompt = (await prompts(id, 1)).prompts[0].messages[0].content;
    assert.match(prompt, /exact values: \["approved","needs_changes","blocked"\]/);
    assert.equal(produced.outcome, outcome === "omit" ? undefined : outcome);
    let expectedStep = 1;
    if (throughPrompt) await advance(id, expectedStep++);
    const beforeIf = await readFile(log, "utf8");
    if (destination) {
      const decision = await advance(id, expectedStep);
      assert.equal(decision.next, destination.id);
      assert.equal(decision.thread, produced.thread);
      assert.match(decision.message, new RegExp("Observed · " + outcome));
      assert.match(decision.message, /Source · Example · step 1[\s\S]*Reason · Approved appears in the notes/);
      assert.equal(await readFile(log, "utf8"), beforeIf);
      assert.deepEqual((await prompts(id, decision.number)).prompts, []);
      const downstream = await advance(id, expectedStep + 1);
      const handoff = (await prompts(id, downstream.number)).prompts[0].messages[0].content;
      assert.match(handoff, new RegExp(`Skill outcome route decision:[\\s\\S]*${outcome} → ${destination.name}`));
      assert.doesNotMatch(handoff, /Approved appears in the notes/);
    } else {
      const pause = await post("/api/step", { session: id, expectedStep });
      assert.equal(pause.status, 409);
      assert.match((await pause.json()).error, outcome === "omit" ? /no structured outcome/ : /no route for outcome “unknown”/);
      assert.equal(await readFile(log, "utf8"), beforeIf);
    }
  }
  const localOutcome = await post("/api/sessions", {
    ...reviewFlow,
    entry: localSkill.id,
    skills: [localSkill, ...reviewFlow.skills.slice(1)],
    edges: [[localSkill.id, outcomeIf.id, ""], ...reviewRoutes],
  }).then((response) => response.json());
  assert.equal((await advance(localOutcome.id, 0)).outcome, "blocked");
  assert.equal((await advance(localOutcome.id, 1)).next, report.id);

  const human = { id: "human", kind: "human-review", name: "Human review", prompt: "Ready for testing?", responseMode: "optional" };
  const auditedHuman = await startBranch({
    ...branchFlow,
    skills: [linked, branch, human, repair],
    edges: [[linked.id, branch.id, ""], [branch.id, human.id, "pass"], [branch.id, repair.id, "fail"]],
  });
  await auditState(auditedHuman, "verified_local", "passed", 0);
  const auditDecision = await advance(auditedHuman.id, 1);
  const waitingAfterAudit = (await advance(auditedHuman.id, 2)).awaitingReview;
  assert.equal(waitingAfterAudit.source.message, auditDecision.message);
  assert.deepEqual(waitingAfterAudit.auditSummary, {
    name: linked.name,
    message: "Earlier Codex result",
    files: ["handoff.txt"],
  });
  assert.deepEqual((await advance(auditedHuman.id, 2)).awaitingReview, waitingAfterAudit);

  const document = { ...plain, id: "document", name: "Document", readWorkspace: true };
  const rewriteFlow = {
    ...branchFlow,
    skills: [{ ...linked, auditTarget: branch.id }, { ...branch, retryLimit: 2 }, human, document, repair],
    edges: [[linked.id, branch.id, ""], [branch.id, human.id, "pass"], [branch.id, repair.id, "fail"],
      [human.id, document.id, "Accept and write documentation"], [human.id, linked.id, "Request a major rewrite", "rewrite"]],
  };
  const candidate = await startBranch(rewriteFlow);
  await auditState(candidate, "verified_local", "passed", 0);
  await advance(candidate.id, 1);
  const options = (await advance(candidate.id, 2)).awaitingReview.options;
  assert.deepEqual(options, [{ id: document.id, label: "Accept and write documentation" },
    { id: linked.id, label: "Request a major rewrite", requiresFeedback: true }]);
  const respond = (expectedStep, route, response = "") => post("/api/step", { session: candidate.id, expectedStep, review: { route, response } });
  const missingRewrite = await respond(2, linked.id, "  ");
  assert.equal(missingRewrite.status, 400);
  assert.match((await missingRewrite.json()).error, /feedback.*rewrite/i);
  const originalEvidence = await readFile(path.join(candidate.evidence, "state.json"), "utf8");
  const feedback = "Replace the original implementation.\nKeep the public input format.";
  const rewritten = await respond(2, linked.id, feedback);
  assert.equal(rewritten.status, 200);
  const decisionToRewrite = await rewritten.json();
  assert.deepEqual(decisionToRewrite.humanReview, { route: linked.id, response: feedback, rewrite: true });
  assert.equal(decisionToRewrite.thread, candidate.thread);
  await advance(candidate.id, 3);
  const newAudit = ".skill-graph-audits/rewrite-3/if-2";
  const rewritePrompt = (await prompts(candidate.id, 4)).prompts[0].messages[0].content;
  assert.ok(rewritePrompt.includes(newAudit));
  assert.ok(rewritePrompt.includes(feedback));
  const missingNewAudit = await post("/api/step", { session: candidate.id, expectedStep: 4 });
  assert.equal(missingNewAudit.status, 409);
  assert.ok((await missingNewAudit.json()).error.includes(newAudit));
  const newEvidence = path.join(candidate.workspace, newAudit);
  await mkdir(newEvidence, { recursive: true });
  await auditState({ ...candidate, evidence: newEvidence }, "verified_local", "passed", 0);
  const secondPass = await advance(candidate.id, 4);
  assert.equal(secondPass.next, human.id);
  assert.ok(secondPass.message.includes(newAudit));
  assert.equal(await readFile(path.join(candidate.evidence, "state.json"), "utf8"), originalEvidence);
  const accepted = await respond(5, document.id);
  assert.equal(accepted.status, 200);
  await auditState({ ...candidate, evidence: newEvidence }, "verified_local", "passed", 0, { stale: true });
  assert.equal((await post("/api/step", { session: candidate.id, expectedStep: 6 })).status, 409);
  await auditState({ ...candidate, evidence: newEvidence }, "verified_local", "passed", 0);
  const documented = await advance(candidate.id, 6);
  assert.equal(documented.thread, candidate.thread);
  assert.equal(documented.next, null);
  assert.match((await prompts(candidate.id, 7)).prompts[0].messages[0].content, /Approved audit evidence.*rewrite-3\/if-2/s);
  const lastTurn = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse).at(-1);
  assert.equal(lastTurn.args[lastTurn.args.indexOf("--sandbox") + 1], "read-only");
  assert.ok(lastTurn.args.includes("features.shell_tool=true"));

  const humanFlow = {
    ...flow,
    skills: [linked, human, plain, repair],
    edges: [[linked.id, human.id, ""], [human.id, plain.id, "Approve"], [human.id, repair.id, "Request changes"]],
  };
  const savedHuman = await post("/api/workflows", { name: "Human review workflow", flow: humanFlow });
  assert.equal(savedHuman.status, 201);
  const humanWorkflow = (await savedHuman.json()).id;
  const humanDefinition = await fetch(base + "/api/workflows/" + humanWorkflow).then((response) => response.json());
  assert.deepEqual(humanDefinition.flow.skills, humanFlow.skills);
  assert.deepEqual(humanDefinition.flow.edges, humanFlow.edges);
  const duplicateHumanChoice = { ...humanFlow, edges: [...humanFlow.edges.slice(0, 2), [human.id, repair.id, " approve "]] };
  assert.equal((await post("/api/sessions", duplicateHumanChoice)).status, 400);
  const { id: waiting } = await post("/api/sessions", humanFlow).then((response) => response.json());
  const reviewStart = await advance(waiting, 0);
  const beforeHuman = await readFile(log, "utf8");
  const awaiting = await advance(waiting, 1);
  assert.deepEqual(awaiting.awaitingReview, {
    name: human.name,
    prompt: human.prompt,
    responseMode: "optional",
    source: { name: linked.name, message: reviewStart.message, files: reviewStart.files },
    options: [{ id: plain.id, label: "Approve" }, { id: repair.id, label: "Request changes" }],
  });
  assert.deepEqual(await advance(waiting, 1), awaiting);
  const beforeResponse = await fetch(base + "/api/sessions/" + waiting).then((response) => response.json());
  assert.equal(beforeResponse.history.length, 1);
  assert.equal(beforeResponse.history[0].next, human.id);
  assert.equal((await post("/api/step", { session: waiting, expectedStep: 1, review: { route: "unknown", response: "" } })).status, 400);
  assert.equal((await post("/api/step", { session: waiting, expectedStep: 1, review: { response: "Missing choice" } })).status, 400);
  const responseText = "Test with a 320 px viewport.\n  Keep this indentation.";
  const submitted = await post("/api/step", { session: waiting, expectedStep: 1, review: { route: repair.id, response: responseText } });
  assert.equal(submitted.status, 200);
  const decision = await submitted.json();
  assert.equal(decision.next, repair.id);
  assert.equal(decision.thread, reviewStart.thread);
  assert.equal(decision.message, "Decision · Request changes → Repair\n\nWritten response\n" + responseText);
  assert.equal(await readFile(log, "utf8"), beforeHuman);
  assert.equal((await post("/api/step", { session: waiting, expectedStep: 1, review: { route: plain.id, response: "" } })).status, 409);
  assert.equal((await post("/api/step", { session: waiting, expectedStep: 2, review: { response: "Unexpected review" } })).status, 400);
  assert.equal((await advance(waiting, 2)).thread, reviewStart.thread);
  const following = (await prompts(waiting, 3)).prompts[0].messages[0].content;
  assert.ok(following.includes("Human review:\n" + decision.message));
  assert.doesNotMatch(following, /Earlier Codex result/);
  const humanArchive = await fetch(base + "/api/sessions/" + waiting).then((response) => response.json());
  assert.deepEqual(humanArchive.history[1].humanReview, { route: repair.id, response: responseText });

  for (const responseMode of ["required", "none"]) {
    const inputFlow = { ...flow, entry: human.id, skills: [{ ...human, responseMode }, plain], edges: [[human.id, plain.id, ""]] };
    const { id: inputRun } = await post("/api/sessions", inputFlow).then((response) => response.json());
    const waitingForInput = (await advance(inputRun, 0)).awaitingReview;
    assert.equal(waitingForInput.source.message, flow.goal);
    assert.deepEqual(waitingForInput.options, [{ id: plain.id, label: plain.name }]);
    const submit = (response) => post("/api/step", { session: inputRun, expectedStep: 0, review: { response } });
    assert.equal((await submit(responseMode === "required" ? " \n " : "Extra response")).status, 400);
    assert.equal((await submit("x".repeat(10001))).status, 400);
    const approvedInput = await submit(responseMode === "required" ? "Enter test input here" : "");
    assert.equal(approvedInput.status, 200);
    assert.equal((await approvedInput.json()).next, plain.id);
  }

  const guardedFlow = {
    ...flow,
    providerDefaults: { codexModel: "gpt-6.2-sol", reasoningEffort: "high" },
    runOptions: { browserPreflight: true, pauseOnRepeat: true },
    skills: [linked, { ...plain, prompt: "Simulate a repeated test blocker" }, repair],
    edges: [[linked.id, plain.id, ""], [plain.id, repair.id, "Retry the check"], [plain.id, linked.id, "Approve"], [repair.id, plain.id, ""]],
  };
  const guardedDefinition = await post("/api/workflows", { name: "Guarded", flow: guardedFlow });
  assert.equal(guardedDefinition.status, 201);
  const savedGuard = await fetch(base + "/api/workflows/" + (await guardedDefinition.json()).id).then((r) => r.json());
  assert.deepEqual(savedGuard.flow.runOptions, guardedFlow.runOptions);
  assert.deepEqual(savedGuard.flow.providerDefaults, guardedFlow.providerDefaults);
  const guardedRun = await post("/api/sessions", guardedFlow).then((r) => r.json());
  assert.equal(guardedRun.preflight.status, "passed");
  const beforeGuard = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(beforeGuard.at(-1).preflight, true);
  await advance(guardedRun.id, 0);
  const guardPrompt = (await prompts(guardedRun.id, 1)).prompts[0];
  assert.equal(guardPrompt.model, "gpt-6.2-sol");
  assert.equal(guardPrompt.reasoningEffort, "high");
  assert.match(guardPrompt.messages[0].content, /Browser launch preflight: Chrome loaded/);
  const guardedTurns = (await readFile(log, "utf8")).trim().split("\n").slice(beforeGuard.length).map(JSON.parse);
  for (const turn of guardedTurns) {
    assert.equal(turn.args[turn.args.indexOf("-m") + 1], "gpt-6.2-sol");
    assert.ok(turn.args.includes('model_reasoning_effort="high"'));
  }
  const firstBlocker = await advance(guardedRun.id, 1);
  assert.equal(firstBlocker.blocker, "required_check_failed");
  assert.equal(firstBlocker.pauseReason, undefined);
  await advance(guardedRun.id, 2);
  const repeated = await advance(guardedRun.id, 3);
  assert.match(repeated.pauseReason, /Repeated blocker “required_check_failed”/);
  assert.equal(repeated.next, repair.id);
  const reopenedGuard = await fetch(base + "/api/sessions/" + guardedRun.id).then((r) => r.json());
  assert.deepEqual(reopenedGuard.preflight, guardedRun.preflight);
  assert.deepEqual(reopenedGuard.history.at(-1), repeated);
  assert.match((await prompts(guardedRun.id, 4)).prompts[0].messages[0].content, /preceding visit.*“required_check_failed”/);
  assert.equal((await advance(guardedRun.id, 4)).skill, repair.id);

  const failureFlow = {
    ...flow,
    skills: [linked, { ...plain, prompt: "Simulate one policy rejection" }],
    edges: [[linked.id, plain.id, ""]],
  };
  const { id: failureRun } = await post("/api/sessions", failureFlow).then((r) => r.json());
  const beforeFailure = await advance(failureRun, 0);
  const policyRejection = await post("/api/step", { session: failureRun, expectedStep: 1 });
  assert.equal(policyRejection.status, 500);
  assert.equal((await policyRejection.json()).category, "policy");
  const failedArchive = await fetch(base + "/api/sessions/" + failureRun).then((r) => r.json());
  assert.equal(failedArchive.history.length, 1);
  assert.equal(failedArchive.history[0].next, plain.id);
  assert.equal(failedArchive.failures.length, 1);
  assert.equal(failedArchive.failures[0].number, 2);
  assert.equal(failedArchive.failures[0].category, "policy");
  const recovered = await advance(failureRun, 1);
  assert.equal(recovered.thread, beforeFailure.thread);
  assert.equal(recovered.next, null);
});
