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
const researchTrials = [
  { id: "sensitivity", task: "Compare the sensitivity of the estimator to the baseline parameter." },
  { id: "diagnostic", task: "Check whether independent residuals reveal a systematic error." },
];

async function assertSavedSkills(base, stored, submitted) {
  assert.equal(stored.length, submitted.length);
  for (const [index, node] of stored.entries()) {
    const {system, ...original} = submitted[index];
    if (original.skillPath) {
      const {skillPath, ...other} = original;
      assert.deepEqual(node, {...other, librarySkill:path.basename(path.dirname(skillPath)), usesTools:true});
      continue;
    }
    if (typeof system !== "string") {
      assert.deepEqual(node, original);
      continue;
    }
    const {librarySkill, ...configuration} = node;
    assert.deepEqual(configuration, original);
    const result = await fetch(base + "/api/skill-source?" + new URLSearchParams({librarySkill}));
    assert.equal(result.status, 200);
    assert.ok((await result.json()).content.includes(system));
  }
}

async function startTestServer(t, { installResearchSkill = false, importExamples = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "skill-arcade-test-"));
  const cli = path.join(dir, "fake-codex.cjs");
  const log = path.join(dir, "turns.jsonl");
  const transcript = path.join(dir, "transcript.jsonl");
  const audit = path.join(dir, "fake-audit.py");
  const installed = path.join(dir, "installed", "rb-example", "SKILL.md");
  const disabled = path.join(dir, "installed", "rb-disabled", "SKILL.md");
  const conductResearch = installResearchSkill ? path.join(dir, "installed", "conduct-research", "SKILL.md") : "";
  let server;
  async function stop() {
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill();
      await once(server, "close");
    }
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  await Promise.all([
    ...["server.js", "session-lock.js", "workflow-review.js", "handoffs.js", "skill-dependencies.js", "skill-library.js", "runtime", "run-connections.js", "skill-catalog.js", "skill-definitions.js", "skill-snapshots.js", "prompt-records.js", "sessions.js", "workflows.js", "local-model.js", "audit-outcome.js", "browser-preflight.js", "isolated-tests.js", "parallel-trials.js", "message-boards.js", "package.json", "step-schema.json", "public", "skills"].map(
      (name) => cp(path.join(project, name), path.join(dir, name), { recursive: true }),
    ),
    symlink(path.join(project, "node_modules"), path.join(dir, "node_modules")),
    cp(path.join(project, "skills/build/SKILL.md"), installed),
    cp(path.join(project, "skills/build/SKILL.md"), disabled),
  ]);
  if (conductResearch) {
    // Use the test research package in this disposable library.
    await rm(path.join(dir, "skills", "conduct-research"), {recursive:true,force:true});
    await mkdir(path.dirname(conductResearch), { recursive: true });
    await writeFile(conductResearch, "---\nname: conduct-research\ndescription: Research fixture\n---\nCompare the results of the assigned trials.\n");
  }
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
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2);
const researchTrials = ${JSON.stringify(researchTrials)};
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
    if (method === 'skills/list') fs.appendFileSync(process.env.ARCADE_TEST_LOG+'.discovery','list\\n');
    if (method === 'skills/list') console.log(JSON.stringify({id, result: {data: [{
      cwd: params.cwds[0], skills: [
        {name: 'rb-example', path: process.env.ARCADE_TEST_SKILL, description: 'Example', enabled: true},
        {name: 'rb-disabled', path: process.env.ARCADE_TEST_DISABLED, enabled: false},
        ...(process.env.ARCADE_TEST_RESEARCH ? [
          {name: 'conduct-research', path: process.env.ARCADE_TEST_RESEARCH, description: 'Research fixture', enabled: true},
        ] : []),
      ],
    }]}}));
  });
} else {
  const prompt = fs.readFileSync(0, 'utf8');
  const thread = args.includes('resume') ? args.at(-2) : randomUUID();
  fs.appendFileSync(process.env.ARCADE_TEST_LOG, JSON.stringify({prompt, args, thread, cwd: process.cwd()}) + '\\n');
  const turn = randomUUID();
  const append = (entry) => fs.appendFileSync(process.env.ARCADE_TEST_TRANSCRIPT, JSON.stringify(entry) + '\\n');
  const user = (text) => append({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}});
  append({type:'event_msg',payload:{type:'task_started',turn_id:turn}});
  user(prompt);
  const linked = prompt.includes('description: Implement the plan.');
  const research = prompt.includes('description: Research fixture');
  console.log(JSON.stringify({type: 'thread.started', thread_id: thread}));
  if (prompt.includes('Simulate one policy rejection') && !fs.existsSync('.policy-attempt')) {
    fs.writeFileSync('.policy-attempt', '');
    console.log(JSON.stringify({type: 'turn.failed', error: {message: 'Invalid prompt: your prompt was flagged as potentially violating our usage policy.'}}));
    process.exit(1);
  }
  const output = args[args.indexOf('--output-last-message') + 1];
  const returnArtifact = (message, path, content, nextSkill = '') => {
    fs.writeFileSync(output, JSON.stringify({message, files: [{path, encoding: 'utf8', content}], nextSkill}));
  };
  if (prompt.includes('Step directions: Write a board test post')) {
    returnArtifact('Recorded a note', 'board-posts/methods.md', 'Use stratified samples.');
    process.exit();
  }
  if (prompt.includes('Step directions: Prepare the trial plan fixture.')) {
    const kind = prompt.match(/Trial plan type: (valid|invalid|missing)/)[1];
    if (kind === 'missing') {
      returnArtifact('Planned research without specifying trials', 'research/design.md', 'Research design without trials');
    } else {
      const trials = kind === 'valid' ? researchTrials : [researchTrials[0], researchTrials[0]];
      returnArtifact('Prepared the research trial plan', 'research/trial-plan.json', JSON.stringify({trials}));
    }
    process.exit();
  }
  const trial = !args.includes('resume') && researchTrials.find(({task}) => prompt.includes(task));
  if (trial) {
    console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'node check.js',exit_code:0,status:'completed'}}));
    // Wait until the sibling has started, so sequential dispatch cannot pass.
    const sibling = researchTrials.find(({id}) => id !== trial.id);
    const deadline = Date.now() + 5000;
    const timer = setInterval(() => {
      const turns = fs.readFileSync(process.env.ARCADE_TEST_LOG, 'utf8').split('\\n').slice(0, -1).map(JSON.parse);
      if (turns.some((turn) => turn.args && !turn.args.includes('resume') && turn.prompt.includes(sibling.task))) {
        clearInterval(timer);
        const noteFiles = fs.readdirSync('.').filter(name => name === 'board-note.md' || name.startsWith('board-post-'));
        for (const name of noteFiles) fs.writeFileSync(name, 'Board note from ' + trial.id);
        const script = '#!/usr/bin/env node\\nconsole.log(42)\\n';
        fs.writeFileSync('check.js', script);
        fs.chmodSync('check.js', 0o755);
        fs.writeFileSync(output, JSON.stringify({ message:'Worker finding for ' + trial.id, nextSkill:'', files:[
          {path:'result.json', encoding:'utf8', content:JSON.stringify({trial:trial.id})},
          {path:'check.js', encoding:'utf8', content:script}
        ] }));
        fs.appendFileSync(process.env.ARCADE_TEST_LOG, JSON.stringify({completedTrial: trial.id}) + '\\n');
      } else if (Date.now() > deadline) {
        console.error('The sibling trial did not start while this worker was running.');
        process.exit(1);
      }
    }, 20);
    return;
  }
  if (research) {
    returnArtifact('Author synthesis of the completed trials', 'research/synthesis.md', 'Author combined the two trial reports');
    process.exit();
  }
  if (prompt.includes('Step directions: Write the independent review fixture draft')) {
    const revision = prompt.includes('Revisited theory review finding') ? 3 : prompt.includes('First theory review finding') ? 2 : 1;
    returnArtifact('Private author conversation for draft ' + revision, 'drafts/claim.md', 'Draft bytes for revision ' + revision,
      revision === 1 ? 'pre-review' : 'funding-review');
    process.exit();
  }
  if (prompt.includes('Step directions: Check the mathematical claim independently')) {
    const finding = prompt.includes('step-00005') ? 'Revisited theory review finding' : 'First theory review finding';
    returnArtifact(finding, 'reports/theory.md', finding + ' report bytes');
    process.exit();
  }
  if (prompt.includes('Step directions: Check the funding evidence independently')) {
    returnArtifact('Funding review finding', 'reports/funding.md', 'Funding report bytes');
    process.exit();
  }
  if (prompt.includes('Simulate a repeated test blocker')) {
    const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
    if (!schema.required.includes('blocker')) process.exit(2);
    fs.writeFileSync(output, JSON.stringify({message: 'A required check is failing.', files: [], nextSkill: 'repair', blocker: 'required_check_failed'}));
    process.exit();
  }
  if (prompt.includes('Step directions: Survive abrupt shutdown') && !fs.existsSync('orphan-started')) {
    fs.writeFileSync('orphan-started','');
    setTimeout(() => { fs.writeFileSync('orphan-finished',''); process.exit(0); }, 1500);
    return;
  }
  if (prompt.includes('Step directions: Hold until stopped') && !fs.existsSync('stopping')) {
    const child = require('node:child_process').spawn(process.execPath, ['-e',
      "process.on('SIGTERM',()=>{});require('node:fs').writeFileSync('descendant',String(process.pid));setTimeout(()=>{},8000)"]);
    process.on('SIGTERM', () => {
      fs.writeFileSync('stopping', '');
      setTimeout(()=>{ fs.writeFileSync('exited',''); process.exit(0); }, 800);
    });
    fs.writeFileSync('started', '');
    setTimeout(()=>process.exit(2),10000);
    return;
  }
  let outcome = prompt.match(/Step directions: Simulate outcome ([a-z_]+)/)?.[1];
  if (['omit','unknown'].includes(outcome)) {
    if (fs.existsSync('retry')) outcome = 'approved';
    else fs.writeFileSync('retry','yes');
  }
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
  let base;
  async function launch() {
    const server = spawn(process.execPath, ["server.js"], {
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
        ARCADE_TEST_RESEARCH: conductResearch,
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
    return { server, base: "http://127.0.0.1:" + ready.match(/\d+$/)[0] };
  }
  async function restart() {
    await stop();
    ({base, server} = await launch());
  }
  await restart();
  const post = (endpoint, body, method = "POST") => fetch(base + endpoint, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (importExamples) {
    const setup = await post("/api/skill-library/settings", {
      sources:[{id:"fixture",label:"Test skill directory",path:path.join(dir,"installed"),enabled:true}],
      excluded:["rb-disabled"]
    });
    assert.equal(setup.status,200, await setup.text());
    const refreshed=await post("/api/skill-library/refresh",{});
    const imported=await refreshed.json();
    assert.equal(refreshed.status,200,JSON.stringify(imported));
    assert.ok(imported.imported.includes("rb-example"), JSON.stringify(imported));
  }
  return { get base() { return base; }, dir, log, installed, disabled, conductResearch, post, restart, launch };
}

test("installed skills run after the initial prompt in the same Codex session", { timeout: 45000 }, async (t) => {
  const { base, dir, log, installed, disabled, post } = await startTestServer(t);
  const catalog = await fetch(base + "/api/skill-library").then(r => r.json());
  assert.ok(catalog.skills.some(s => s.id === "rb-example" && s.toolAccess));
  assert.ok(!catalog.skills.some(s => s.id === "rb-disabled"));
  const skillSource = () => fetch(base + "/api/skill-source?librarySkill=rb-example").then(r => r.json());
  const originalSource = await readFile(installed, "utf8");
  assert.equal((await skillSource()).content, originalSource);
  const revisedSource = originalSource + "\nNew instructions on disk.\n";
  await writeFile(installed, revisedSource);
  assert.equal((await skillSource()).content, originalSource);
  assert.equal((await post("/api/skill-library/refresh", {})).status, 200);
  assert.equal((await skillSource()).content, revisedSource);
  await writeFile(installed, originalSource);
  assert.equal((await post("/api/skill-library/refresh", {})).status, 200);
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
    assert.ok([400,404,409].includes(invalid.status), await invalid.text());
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
  await assertSavedSkills(base, reopened.flow.skills, flow.skills);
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
  assert.equal(last.reviewerThread, undefined);
  const [initial, skill, review, ...extraTurns] = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(extraTurns, []);
  assert.ok(initial.prompt.includes(flow.goal));
  assert.ok(!initial.args.includes("resume"));
  assert.ok(skill.prompt.includes(originalSource));
  assert.ok(!skill.prompt.includes(installed));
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
  assert.equal(recordedSkill.invokedSkills, undefined);
  assert.equal((await prompts(id, 2)).prompts[0].messages[0].content, review.prompt);
  const zip = Buffer.from(await (await fetch(base + `/api/sessions/${id}.zip`)).arrayBuffer());
  assert.ok(zip.includes(Buffer.from(`${id}/connections.json`)));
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
  assert.equal(saved.skills[0].skillPath, undefined);
  assert.equal(saved.skills[0].librarySkill, "rb-example");
  assert.equal(saved.skills[0].usesTools, true);
  assert.equal(saved.skills[0].system, undefined);

  let returnedFiles;
  const sentMessages = [];
  const local = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString());
    sentMessages.push(request.messages);
    res.writeHead(sentMessages.length === 1 ? 500 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      message: "Local-only result",
      files: returnedFiles ?? [{ path: "local.txt", encoding: "utf8", content: "Local-only file contents" }],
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
  assert.match(handoff, /Files from the local model handoff:[\s\S]*Local-only file contents/);
  assert.doesNotMatch(handoff, /Earlier Codex result|Earlier Codex file contents/);
  const resumed = (await prompts(mixed.id, 4)).prompts[0].messages[0].content;
  assert.doesNotMatch(resumed, /Local-only|Earlier Codex|Handoff from local model steps/);

  const writers = ["first", "next", "third"].map(id => ({ ...localSkill, id }));
  writers[2].prompt = "Prioritise priority.txt.";
  const bounded = await post("/api/sessions", {
    ...flow, skills:[...writers, { ...plain, prompt:writers[2].prompt }], entry:"first",
    edges:[["first","next",""],["next","third",""],["third",plain.id,""]],
  }).then(r=>r.json());
  const large = (path, marker) => ({path, encoding:"utf8",content:marker + "界".repeat(33334) + "END_MARKER"});
  returnedFiles = [large("priority.txt","OBSOLETE")];
  await advance(bounded.id,0);
  returnedFiles = [...[1,2,3,4].map(n=>large(n+".txt","FILE_"+n)),large("priority.txt","LATEST")];
  await advance(bounded.id,1);
  returnedFiles = [];
  const boundedLocal = await advance(bounded.id,2);
  assert.ok(boundedLocal.handoff.inputs.some(f=>f.path==="priority.txt" && f.step===2));
  const boundedPrompt = sentMessages.at(-1)[1].content;
  await advance(bounded.id,3);
  const boundedMixed = (await prompts(bounded.id,4)).prompts[0].messages[0].content;
  for (const text of [boundedPrompt,boundedMixed]) {
    assert.equal(text.split("LATEST").length,2);
    assert.match(text,/\[excerpt\]/);
    assert.match(text,/contents unavailable/);
    assert.doesNotMatch(text,/OBSOLETE|END_MARKER|�/);
    assert.equal(text.match(/FILE_\d/g).length,2);
    assert.ok(Buffer.byteLength(text)<32*1024);
  }
  returnedFiles = undefined;

  const localCodex = { provider: "codex-local", codexLocalProvider: "ollama", codexLocalModel: "qwen3:30b" };
  const localLinked = sessionSkill(linked, localCodex);
  const localReview = sessionSkill(plain, localCodex);
  assert.equal(localLinked.skillPath, installed);
  assert.equal(localLinked.provider, "codex-local");
  assert.equal(sessionSkill(linked, { provider: "local" }).provider, "local");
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
  await assertSavedSkills(base, storedSteering.skills, steeringFlow.skills);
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
  assert.match(mixedSteeredPrompt, /Files from the local model handoff:[\s\S]*Local-only file contents/);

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

  const noLimit = await startBranch(withRetries(undefined));
  await auditState(noLimit, "needs_repair", "failed", 1);
  assert.equal((await advance(noLimit.id, 1)).next, repair.id);
  await advance(noLimit.id, 2);
  await advance(noLimit.id, 3);
  assert.equal((await post("/api/step", {session: noLimit.id, expectedStep:4})).status, 409);
  for (const [definition, next] of [[withRetries(undefined), null], [branchFlow, repair.id]]) {
    const run = await startBranch(definition);
    await auditState(run, "exhausted", "failed", 1);
    const result = await advance(run.id, 1);
    assert.equal(result.next, next);
    assert.equal(result.stopReason, next ? undefined : "Audit round limit reached");
  }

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
    const throughPrompt = ["needs_changes","omit"].includes(outcome);
    if (throughPrompt) {
      definition.skills.push(steering);
      definition.edges = [[linked.id, steering.id, ""], [steering.id, outcomeIf.id, ""], ...reviewRoutes];
    }
    const response = await post("/api/sessions", definition);
    assert.equal(response.status, 201);
    const { id } = await response.json();
    if (!destination) {
      const response = await post("/api/step", { session:id, expectedStep:0 });
      assert.equal((await response.json()).category, "routing");
      assert.deepEqual((await fetch(base+"/api/sessions/"+id).then(r=>r.json())).history, []);
      const rejected = (await prompts(id, 1)).prompts[0].rejectedReply;
      assert.equal(rejected.outcome, outcome === "omit" ? undefined : outcome);
      assert.ok(rejected.message);
    }
    const produced = await advance(id, 0);
    const prompt = (await prompts(id, 1)).prompts[0].messages[0].content;
    assert.match(prompt, /exact values: \["approved","needs_changes","blocked"\]/);
    assert.equal(produced.outcome, destination ? outcome : "approved");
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
      assert.equal((await prompts(id, 1)).prompts.length, 2);
      assert.equal((await advance(id, expectedStep)).next, plain.id);
    }
  }
  {
  // Simulate a decision committed by a version that accepted an unsupported label.
  const legacy = await post("/api/sessions", { ...reviewFlow,
    skills: [{ ...linked, prompt: "Simulate outcome approved" }, ...reviewFlow.skills.slice(1)] }).then(r=>r.json());
  const original = await advance(legacy.id, 0);
  const firstRecord = path.join(dir, "sessions", legacy.id, "step-00001", "step.json");
  await writeFile(firstRecord, JSON.stringify({ ...original, outcome: "unknown" }));
  const recovery = await advance(legacy.id, 1);
  assert.match(recovery.awaitingReview.prompt, /workspace/);
  const retry = await post("/api/step", { session: legacy.id, expectedStep:1, review:{route:linked.id} }).then(r=>r.json());
  assert.equal(retry.next, linked.id);
  assert.equal(retry.outcomeRecovery.step, 1);
  assert.equal((await advance(legacy.id, 2)).outcome, "approved");
  assert.equal((await advance(legacy.id, 3)).next, plain.id);
  assert.equal(JSON.parse(await readFile(firstRecord)).outcome, "unknown");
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
  const afterFailure = await startBranch({
    ...rewriteFlow, skills: [...rewriteFlow.skills, report],
    edges: [...rewriteFlow.edges.filter(edge => edge[2] !== "fail"),
      [branch.id, report.id, "fail"], [report.id, human.id, ""]],
  });
  await auditState(afterFailure, "exhausted", "failed", 1);
  assert.equal((await advance(afterFailure.id, 1)).next, report.id);
  assert.equal((await advance(afterFailure.id, 2)).next, human.id);
  assert.ok((await advance(afterFailure.id, 3)).awaitingReview.options.some(option => option.requiresFeedback));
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
  for (const chain of [[], [steering, followup]]) {
    const steps = [linked, { ...human, responseMode: "required" }, ...chain, { ...plain, independentReview:true }];
    const run = await post("/api/sessions", {
      ...flow, skills:steps, edges:steps.slice(1).map((node,i) => [steps[i].id,node.id,""]),
    }).then(r=>r.json());
    const author = await advance(run.id, 0);
    const decision = await post("/api/step", {session:run.id,expectedStep:1,review:{response:"Check human criterion 82."}});
    assert.equal(decision.status, 200, await decision.text());
    for (let n=2; n < steps.length; n++) await advance(run.id,n);
    const prompt = (await prompts(run.id,steps.length)).prompts[0].messages[0].content;
    for (const instruction of ["Check human criterion 82.", ...chain.map(node=>node.prompt)])
      assert.equal(prompt.split(instruction).length - 1, 1, instruction);
    assert.ok(!prompt.includes(author.message));
  }
  const savedHuman = await post("/api/workflows", { name: "Human review workflow", flow: humanFlow });
  assert.equal(savedHuman.status, 201);
  const humanWorkflow = (await savedHuman.json()).id;
  const humanDefinition = await fetch(base + "/api/workflows/" + humanWorkflow).then((response) => response.json());
  await assertSavedSkills(base, humanDefinition.flow.skills, humanFlow.skills);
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

test("independent Codex reviews use fresh threads and pass archived findings to the author", { timeout: 15000 }, async (t) => {
  const fixture = await startTestServer(t);
  const { log, installed, post, restart } = fixture;
  const author = {
    id: "author", name: "Author", provider: "codex",
    prompt: "Write the independent review fixture draft.",
    system: "Develop the claim and revise it in light of review.",
  };
  const beforeReview = {
    id: "pre-review", name: "Review instruction", kind: "prompt-message",
    prompt: "Check the units of the final estimate.",
  };
  const theoryReview = {
    id: "theory-review", name: "Theory review", provider: "codex", independentReview: true,
    prompt: "Check the mathematical claim independently.",
    system: "Evaluate the proof and report gaps.",
  };
  const fundingReview = {
    ...theoryReview, id: "funding-review", name: "Funding review",
    prompt: "Check the funding evidence independently.",
    system: "Evaluate the proposed costs and report gaps.",
  };
  const afterReview = {
    id: "post-review", name: "Revision directions", kind: "prompt-message",
    prompt: "Revise the draft in response to the archived review.",
  };
  const flow = {
    goal: "Develop a mathematical claim and a funding case for its evaluation.",
    entry: author.id,
    skills: [author, beforeReview, theoryReview, fundingReview, afterReview],
    edges: [
      [author.id, beforeReview.id, "Review initial draft"],
      [author.id, fundingReview.id, "Review revised draft"],
      [beforeReview.id, theoryReview.id, ""],
      [theoryReview.id, afterReview.id, ""],
      [fundingReview.id, theoryReview.id, ""],
      [afterReview.id, author.id, ""],
    ],
    max: 9,
  };
  for (const skill of [
    { ...theoryReview, independentReview: "true" },
    { ...theoryReview, provider: "local", localAddress: "http://127.0.0.1:11434", localModel: "test" },
    { ...theoryReview, skillPath: installed },
    { ...beforeReview, independentReview: true },
  ]) {
    const response = await post("/api/sessions", { ...flow, entry: skill.id, skills: [skill], edges: [] });
    assert.equal(response.status, 400, JSON.stringify(skill));
  }

  const saved = await post("/api/workflows", { name: "Independent reviews", flow });
  assert.equal(saved.status, 201);
  const { id: workflow } = await saved.json();
  const get = (endpoint) => fetch(fixture.base + endpoint).then((response) => response.json());
  const reopened = await get("/api/workflows/" + workflow);
  await assertSavedSkills(fixture.base, reopened.flow.skills, flow.skills);
  const created = await post("/api/sessions", { ...reopened.flow, goal: flow.goal });
  assert.equal(created.status, 201);
  const { id: run } = await created.json();
  const archive = "/api/sessions/" + run;
  const history = [];
  async function advance(skill) {
    const response = await post("/api/step", { session: run, expectedStep: history.length });
    const step = await response.json();
    assert.equal(response.status, 200, step.error);
    assert.equal(step.skill, skill.id);
    history.push(step);
    return step;
  }
  const firstDraft = await advance(author);
  await advance(beforeReview);
  const firstTheory = await advance(theoryReview);
  await advance(afterReview);

  await restart();
  assert.deepEqual((await get(archive)).history, history);
  const secondDraft = await advance(author);
  const funding = await advance(fundingReview);
  const secondTheory = await advance(theoryReview);
  await advance(afterReview);
  const lastDraft = await advance(author);
  assert.equal(lastDraft.next, null);
  assert.equal(lastDraft.limited, true);
  assert.deepEqual((await get(archive)).history, history);

  assert.ok(firstDraft.thread);
  assert.ok(history.every((step) => step.thread === firstDraft.thread));
  const reviewers = [firstTheory, funding, secondTheory];
  assert.ok(reviewers.every((step) => typeof step.reviewerThread === "string" && step.reviewerThread));
  assert.equal(new Set([firstDraft.thread, ...reviewers.map((step) => step.reviewerThread)]).size, 4);

  const turns = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(turns.length, 7);
  const [opening, writing, theory, revising, fund, revisit, finishing] = turns;
  assert.equal(opening.thread, firstDraft.thread);
  assert.ok(!opening.args.includes("resume"));
  for (const turn of [writing, revising, finishing]) {
    assert.ok(turn.args.includes("resume"));
    assert.equal(turn.args.at(-2), firstDraft.thread);
  }
  for (const [turn, step, skill] of [[theory, firstTheory, theoryReview], [fund, funding, fundingReview], [revisit, secondTheory, theoryReview]]) {
    assert.ok(!turn.args.includes("resume"));
    assert.equal(turn.thread, step.reviewerThread);
    assert.ok(turn.args.includes("memories") && turn.args.includes("--disable"));
    assert.equal(turn.cwd, opening.cwd);
    assert.equal(turn.args[turn.args.indexOf("--sandbox") + 1], "read-only");
    assert.ok(turn.args.includes("features.shell_tool=true"));
    for (const text of [flow.goal, skill.system, skill.prompt]) assert.ok(turn.prompt.includes(text));
    assert.equal(turn.prompt.split(beforeReview.prompt).length - 1, step === firstTheory ? 1 : 0);
    for (const privateText of [
      afterReview.prompt, firstDraft.message, secondDraft.message,
      ...reviewers.map((review) => review.message), "Draft bytes for revision", "report bytes",
    ]) assert.ok(!turn.prompt.includes(privateText), privateText);
    assert.equal((await get(archive + "/prompts/" + step.number)).prompts[0].messages[0].content, turn.prompt);
  }

  const artifact = (step, name) => path.join(path.dirname(opening.cwd),
    "step-" + String(step.number).padStart(5, "0"), "files", name);
  const firstDraftPath = artifact(firstDraft, "drafts/claim.md");
  const secondDraftPath = artifact(secondDraft, "drafts/claim.md");
  assert.match(await readFile(firstDraftPath, "utf8"), /revision 1/);
  assert.match(await readFile(secondDraftPath, "utf8"), /revision 2/);
  assert.match(await readFile(artifact(lastDraft, "drafts/claim.md"), "utf8"), /revision 3/);
  assert.ok(theory.prompt.includes(firstDraftPath));
  for (const turn of [fund, revisit]) {
    assert.ok(turn.prompt.includes(secondDraftPath));
    assert.ok(!turn.prompt.includes(firstDraftPath));
  }
  assert.ok(revising.prompt.includes(afterReview.prompt));
  assert.ok(revising.prompt.includes(firstTheory.message));
  assert.ok(revising.prompt.includes(artifact(firstTheory, "reports/theory.md")));
  assert.ok(finishing.prompt.includes(afterReview.prompt));
  for (const review of [funding, secondTheory]) {
    const report = artifact(review, review.files[0]);
    assert.ok(finishing.prompt.includes(review.message));
    assert.ok(finishing.prompt.includes(report));
    assert.match(await readFile(report, "utf8"), /report bytes/);
  }
});

test("parallel research trials finish in separate Codex conversations before author synthesis", { timeout: 30000 }, async (t) => {
  const { base, conductResearch, installed, log, post } = await startTestServer(t, { installResearchSkill: true });
  const design = {
    id: "design", name: "Design", provider: "codex", system: "Prepare the investigation.",
  };
  const research = {
    id: "research", name: "Conduct research", provider: "codex", skillPath: conductResearch,
    prompt: "Synthesize the completed trial results.", parallelTrials: true,
  };
  const flow = {
    goal: "Determine what accounts for the estimator's behavior.",
    entry: design.id,
    edges: [[design.id, research.id, ""]],
    max: 5,
  };
  async function startRun(kind) {
    const designer = { ...design, prompt: `Prepare the trial plan fixture. Trial plan type: ${kind}.` };
    const response = await post("/api/sessions", { ...flow, skills: [designer, research] });
    const result = await response.json();
    assert.equal(response.status, 201, result.error);
    const firstResponse = await post("/api/step", { session: result.id, expectedStep: 0 });
    const first = await firstResponse.json();
    assert.equal(firstResponse.status, 200, first.error);
    assert.equal(first.skill, design.id);
    assert.equal(first.next, research.id);
    return { id: result.id, first };
  }

  const namedBoard = {id:"methods",name:"Methods",skills:["research"],x:1,y:1};
  const namedRun = await post("/api/sessions", { ...flow, boards:[namedBoard], skills:[
    {...design,prompt:"Prepare the trial plan fixture. Trial plan type: valid."}, research
  ]}).then(r=>r.json());
  for (const expectedStep of [0,1]) {
    const response = await post("/api/step",{session:namedRun.id,expectedStep});
    assert.equal(response.status,200,await response.text());
  }
  const namedPosts = await fetch(base + "/api/sessions/"+namedRun.id+"/boards/methods").then(r=>r.json());
  assert.deepEqual(namedPosts.posts.map(post=>post.text).sort(), researchTrials.map(trial=>"Board note from "+trial.id).sort());

  const invalidSetting = await post("/api/sessions", {
    ...flow,
    entry: research.id,
    skills: [{ ...research, skillPath: installed }],
    edges: [],
  });
  assert.equal(invalidSetting.status, 400);

  for (const kind of ["missing", "invalid"]) {
    const { id, first } = await startRun(kind);
    const loggedBefore = await readFile(log, "utf8");
    const failure = await post("/api/step", { session: id, expectedStep: 1 });
    const result = await failure.json();
    assert.ok(failure.status >= 400, JSON.stringify(result));
    assert.match(result.error, /trial/i);
    assert.equal(await readFile(log, "utf8"), loggedBefore);
    const archive = await fetch(base + "/api/sessions/" + id).then((response) => response.json());
    assert.deepEqual(archive.history, [first]);
  }

  // An older valid plan cannot authorize new workers after a later design omits its plan.
  const firstDesign = { ...design, prompt: "Prepare the trial plan fixture. Trial plan type: valid." };
  const changedDesign = { ...design, id: "revised", prompt: "Prepare the trial plan fixture. Trial plan type: missing." };
  const stale = await post("/api/sessions", {
    ...flow, skills: [firstDesign, changedDesign, research],
    edges: [[design.id, changedDesign.id, ""], [changedDesign.id, research.id, ""]],
  });
  const staleRun = (await stale.json()).id;
  for (const expectedStep of [0, 1])
    assert.equal((await post("/api/step", { session: staleRun, expectedStep })).status, 200);
  const staleResult = await post("/api/step", { session: staleRun, expectedStep: 2 });
  assert.equal(staleResult.status, 409);
  assert.match((await staleResult.json()).error, /trial-plan/);

  const turnsBefore = (await readFile(log, "utf8")).trim().split("\n").length;
  const { id, first } = await startRun("valid");
  await writeFile(conductResearch, "Updated after the workers were scheduled.");
  const response = await post("/api/step", { session: id, expectedStep: 1 });
  const synthesis = await response.json();
  assert.equal(response.status, 200, synthesis.error);
  assert.equal(synthesis.skill, research.id);
  assert.equal(synthesis.thread, first.thread);
  assert.equal(synthesis.message, "Author synthesis of the completed trials");
  assert.equal(synthesis.next, null);
  assert.deepEqual(synthesis.trials.map(({ id, status }) => ({ id, status })).sort((a, b) => a.id.localeCompare(b.id)), [
    { id: "diagnostic", status: "completed" }, { id: "sensitivity", status: "completed" },
  ]);
  const archiveUrl = base + "/api/sessions/" + id;
  const archive = await fetch(archiveUrl).then((response) => response.json());
  assert.deepEqual(archive.history, [first, synthesis]);

  const events = (await readFile(log, "utf8")).trim().split("\n").slice(turnsBefore).map(JSON.parse);
  const turns = events.filter((event) => event.args);
  assert.equal(turns.length, 5);
  const [opening, planning, ...laterTurns] = turns;
  const author = laterTurns.at(-1);
  assert.equal(opening.thread, first.thread);
  assert.ok(planning.args.includes("resume"));
  assert.ok(author.args.includes("resume"));
  assert.equal(author.args.at(-2), first.thread);
  for (const turn of laterTurns) {
    assert.ok(turn.prompt.includes("description: Research fixture"));
    assert.ok(!turn.prompt.includes(conductResearch));
  }
  assert.equal(new Set(laterTurns.map((turn) => turn.cwd)).size, 3);
  assert.equal(new Set(laterTurns.map((turn) => turn.thread)).size, 3);
  const archivePath = path.join(path.dirname(author.cwd), "step-00002", "files");
  assert.equal(await readFile(path.join(archivePath, "research/synthesis.md"), "utf8"), "Author combined the two trial reports");
  const archiveZip = Buffer.from(await (await fetch(archiveUrl + ".zip")).arrayBuffer());
  assert.ok(archiveZip.includes(Buffer.from(id + "/trials/step-00002/connections.json")));
  const batch = JSON.parse(await readFile(path.join(path.dirname(author.cwd), "trials/step-00002/connections.json"), "utf8"));
  assert.deepEqual(batch.workers.map(w => w.id), researchTrials.map(t => t.id));
  for (const trial of researchTrials) {
    const worker = laterTurns.slice(0, 2).find((turn) => turn.prompt.includes(trial.task));
    assert.ok(worker, trial.id);
    assert.ok(!worker.args.includes("resume"));
    assert.ok(worker.args.includes("memories") && worker.args.includes("--disable"));
    assert.equal(worker.args[worker.args.indexOf("--sandbox") + 1], "workspace-write");
    assert.equal(synthesis.trials.find(({ id }) => id === trial.id).thread, worker.thread);
    const completion = events.findIndex((event) => event.completedTrial === trial.id);
    assert.ok(completion >= 0 && completion < events.indexOf(author));
    const prefix = `trials/step-00002/${trial.id}`;
    const report = `${prefix}/report.md`;
    const note = `${prefix}/board-note.md`;
    const evidence = `${prefix}/evidence/result.json`;
    const receipt = JSON.parse(await readFile(path.join(archivePath, prefix, "commands.json"), "utf8"));
    assert.deepEqual(receipt, { commands: [{ command: "node check.js", exitCode: 0, status: "completed" }], omitted: 0 });
    const suppliedReport = author.prompt.split("\n").find((line) =>
      line.includes(`${prefix}/`) && line.endsWith("/report.md"));
    assert.ok(suppliedReport, trial.id);
    assert.ok(worker.prompt.includes(flow.goal));
    assert.ok(worker.prompt.includes("/step-00001/files/research/trial-plan.json"));
    assert.ok(!worker.prompt.includes(first.message));
    assert.match(await readFile(path.join(archivePath, report), "utf8"), new RegExp("Worker finding for " + trial.id));
    assert.equal(await readFile(path.join(archivePath, note), "utf8"), "Board note from " + trial.id);
    assert.equal(synthesis.fileExecuteBits[`${prefix}/evidence/check.js`], 0o111);
    assert.deepEqual(JSON.parse(await readFile(path.join(archivePath, evidence), "utf8")), { trial: trial.id });
    for (const file of [report, note, evidence]) {
      assert.ok(synthesis.files.includes(file));
      assert.ok(archiveZip.includes(Buffer.from(`${id}/output/${file}`)));
    }
  }
});

test("the stored graph controls board posts, delivery, and display", async t => {
  const {base, post, log} = await startTestServer(t);
  const nodes = ["writer","reader","other"].map(id => ({
    id, name:id, provider:"codex", system:"Carry out the assigned step.", prompt:"Read findings."
  }));
  nodes[0].prompt = "Write a board test post.";
  nodes[0].requireBoardPost = true;
  const boards = [{id:"methods", name:"Methods", x:0.1, y:0.2, skills:["writer","reader"]}];
  const flow = {skills:nodes,boards,goal:"Test sharing.",entry:"writer",max:5,edges:[["writer","reader",""],["reader","other",""]]};
  const saved = await post("/api/workflows",{name:"Board test",flow});
  assert.equal(saved.status,201);
  const {id:workflow} = await saved.json();
  assert.deepEqual((await fetch(base+"/api/workflows/"+workflow).then(r=>r.json())).flow.boards,boards);
  const {id} = await post("/api/sessions",flow).then(r=>r.json());
  for (let n=0;n<3;n++) {
    const step = await post("/api/step",{session:id,expectedStep:n});
    assert.equal(step.status,200,await step.text());
  }
  const turns=(await readFile(log,"utf8")).trim().split("\n").map(JSON.parse).filter(turn=>turn.args);
  assert.equal(turns.at(-1).thread, turns.at(-2).thread);
  assert.ok(turns.at(-1).args.includes("resume"));
  const reader=turns.at(-2).prompt, other=turns.at(-1).prompt;
  assert.match(reader,/Board connections: Methods \[methods\]: writer \[writer\], reader \[reader\]/);
  assert.match(reader,/Incoming: writer \[writer\]/);
  assert.match(reader,/Next: other \[other\]/);
  assert.match(other,/Next: end of workflow/);
  assert.match(other,/Board connections: none on this turn/);
  assert.match(reader,/Connected message board: Methods/);
  assert.match(reader,/Use stratified samples\./);
  assert.doesNotMatch(other,/Connected message board|Use stratified samples/);
  const archive=await fetch(base+"/api/sessions/"+id+"/boards/methods").then(r=>r.json());
  assert.deepEqual(archive.posts,[{step:1,author:"writer",text:"Use stratified samples."}]);
  const privateRun=await post("/api/sessions",{...flow,boards:[]}).then(r=>r.json());
  const disallowed=await post("/api/step",{session:privateRun.id,expectedStep:0});
  assert.match((await disallowed.json()).error,/connected board/);
  const requiredFlow = { ...flow, skills: [{ ...nodes[0], requiredFiles: [{path:"research/report.md"}] }, ...nodes.slice(1)] };
  const required = await post("/api/sessions",requiredFlow).then(r => r.json());
  const rejected = await post("/api/step",{session:required.id,expectedStep:0});
  assert.match((await rejected.json()).error,/Missing required files: research\/report.md/);
  const recorded = await fetch(base + "/api/sessions/" + required.id + "/prompts/1").then(r => r.json());
  assert.match(recorded.prompts[0].messages[0].content,/Declared deliverables: research\/report.md/);
  assert.match(recorded.prompts[0].messages[0].content,/Writable board files \(required, UTF-8\): board-posts\/methods.md/);
});

test("fresh runs read shared files and replays use the captured files after the originals disappear", async t => {
  const {base, dir, installed, post} = await startTestServer(t);
  const shared = path.join(dir, "skills", "review", "SKILL.md");
  const firstText = await readFile(shared, "utf8");
  const secondText = firstText + "\nRevised shared instructions.\n";
  const skill = {id: "review", name: "Reviewer", librarySkill: "review", independentReview: true,
    prompt: "Apply the criteria for this workflow.", provider: "codex"};
  const flow = {entry: skill.id, skills: [skill], edges: [], max: 1, goal: "Review the research."};
  async function start(route) {
    const result = await post(route, route === "/api/sessions" ? flow : {});
    const body = await result.json();
    assert.equal(result.status, 201, JSON.stringify(body));
    return body.id;
  }
  const first = await start("/api/sessions");
  await writeFile(shared, secondText);
  const fresh = await start("/api/sessions");
  await rm(shared);
  const replay = await start("/api/sessions/" + first + "/replay");
  for (const [id, expected] of [[first, firstText], [fresh, secondText], [replay, firstText]]) {
    const captured = await fetch(base + "/api/skill-source?" + new URLSearchParams({session: id, node: skill.id})).then(r => r.json());
    assert.equal(captured.content, expected);
    assert.match(captured.digest, /^[0-9a-f]{64}$/);
    const result = await post("/api/step", {session: id, expectedStep: 0});
    assert.equal(result.status, 200, await result.text());
    const [record] = (await fetch(base + "/api/sessions/" + id + "/prompts/1").then(r => r.json())).prompts;
    assert.equal(record.participant, "Independent reviewer");
    assert.ok(record.messages[0].content.includes(expected));
    assert.ok(record.messages[0].content.includes(skill.prompt));
    assert.equal(record.messages[0].content.includes("Revised shared instructions."), id === fresh);
  }
  // Installed skills also replay when the runtime can no longer read the live source.
  const linked = {...skill, independentReview: false, skillPath: installed};
  delete linked.librarySkill;
  const original = await (await post("/api/sessions", {...flow, skills: [linked]})).json();
  await rm(installed);
  await rm(path.join(dir,"skills","rb-example","SKILL.md"));
  const pinned = await start("/api/sessions/" + original.id + "/replay");
  assert.equal((await post("/api/step", {session: pinned, expectedStep: 0})).status, 200);
});


test("hidden skills and elements are reported and still run through to completion", async t => {
  const { base, post } = await startTestServer(t, { importExamples: false });
  const settings = await fetch(base + "/api/skill-library").then(r => r.json());
  assert.deepEqual(settings.hidden, ["build", "test", "deliver"]);
  for (const id of settings.hidden) assert.ok(settings.skills.some(skill => skill.id === id));
  const element = { id: "message", name: "Forward findings", kind: "prompt-message", prompt: "Continue." };
  const skill = { id: "renamed", name: "Produce model", librarySkill: "build", provider: "codex", prompt: "" };
  const board = { id: "notes", name: "Team notes", skills: [], x: 0.5, y: 0.2 };
  const flow = { skills: [element, skill], boards: [board], goal: "Verify visibility.", entry: element.id,
    edges: [[element.id, skill.id, ""]], max: 4 };
  const changed = await post("/api/skill-library/settings", { hiddenElements: ["prompt-message", "message-board", "if"] });
  assert.equal(changed.status, 200);
  const started = await post("/api/sessions", flow);
  const run = await started.json();
  assert.equal(started.status, 201, JSON.stringify(run));
  const expected = { skills: ["build"], elements: ["prompt-message", "message-board"] };
  assert.deepEqual(run.hiddenItems, expected);
  const read = () => fetch(base + "/api/sessions/" + run.id).then(r => r.json());
  assert.deepEqual((await read()).hiddenItems, expected);
  for (const expectedStep of [0, 1]) {
    const step = await post("/api/step", { session: run.id, expectedStep });
    assert.equal(step.status, 200, await step.text());
  }
  assert.deepEqual((await read()).history.map(step => step.skill), ["message", "renamed"]);
  await post("/api/skill-library/settings", { hidden: [], hiddenElements: [] });
  const replay = await post("/api/sessions/" + run.id + "/replay", {});
  assert.deepEqual((await replay.json()).hiddenItems, { skills: [], elements: [] });
  assert.deepEqual((await read()).hiddenItems, { skills: [], elements: [] });
});

test("shipped workflows open and capture their skills before any import", async t => {
  const {base, dir, post, log} = await startTestServer(t, {importExamples:false});
  const examples = [
    {id:"general-research", name:"General Research", revision:12},
    {id:"five-skill-software", name:"Simple software workflow", revision:17},
    {id:"aefc8867-4811-46a3-8eb4-ad53461b71a4", name:"Software development with review loops", revision:8},
    {id:"theoretical-research-and-grants", name:"Theoretical research and grant writing", revision:7},
  ];
  // Use the shipped revisions even if the developer has saved newer personal edits.
  for (const {id,revision} of examples) {
    await mkdir(path.join(dir,"workflows",id), {recursive:true});
    for (const file of [id+".json", path.join(id, revision+".json")]) {
      await cp(path.join(project,"workflows",file), path.join(dir,"workflows",file));
    }
  }
  const settings = await fetch(base+"/api/skill-library").then(r=>r.json());
  assert.ok(settings.skills.some(s=>s.id==="conduct-research" && s.toolAccess));
  const hidden = await post("/api/skill-library/settings",{hidden:["conduct-research"],excluded:["conduct-research"]});
  assert.equal(hidden.status,200,await hidden.text());
  const shelf = await fetch(base+"/api/workflows").then(r=>r.json());
  assert.deepEqual(shelf.workflows,examples);
  for (const {id} of shelf.workflows) {
    const {flow} = await fetch(base+"/api/workflows/"+id).then(r=>r.json());
    assert.ok(flow.skills.every(node=>!node.skillPath));
    const defaults = {...flow.providerDefaults, provider:"local"};
    const local = {...flow, goal:"Local brief", providerDefaults:defaults, skills:flow.skills.map(s=>sessionSkill(s,defaults))};
    assert.ok(local.skills.every(node=>node.kind || node.provider === "local"));
    const incompatible = await post("/api/sessions", local);
    assert.equal(incompatible.status,400);
    const problem = (await incompatible.json()).error;
    for (const node of local.skills.filter(s=>s.usesTools || s.independentReview || s.readWorkspace)) assert.ok(problem.includes(node.name),problem);
    const review = await post("/api/workflow-review", {flow:local, goal:local.goal});
    assert.equal(review.status,200);
    assert.match((await review.json()).notice,/local/i);
    const viaCLI = {...defaults,provider:"codex-local",codexLocalProvider:"ollama",codexLocalModel:"fake"};
    const localCLIFlow = {...local,providerDefaults:viaCLI,skills:flow.skills.map(s=>sessionSkill(s,viaCLI))};
    assert.ok(localCLIFlow.skills.every(node=>node.kind || node.provider==="codex-local"));
    assert.equal((await post("/api/sessions",localCLIFlow)).status,201);
    assert.match((await (await post("/api/workflow-review",{flow:localCLIFlow})).json()).notice,/local/i);
    await assert.rejects(readFile(log),{code:"ENOENT"});
    const response = await post("/api/sessions",{...flow,goal:"Check the distribution."});
    const session = await response.json();
    assert.equal(response.status,201,JSON.stringify(session));
    const {flow:captured,canReplay} = await fetch(base+"/api/sessions/"+session.id).then(r=>r.json());
    assert.ok(canReplay);
    if (id === "aefc8867-4811-46a3-8eb4-ad53461b71a4") {
      const audit = captured.skillDependencies.find(d=>d.librarySkill==="rb-audit-test-suite");
      const params = new URLSearchParams({session:session.id,node:audit.key});
      const dependency = await fetch(base+"/api/skill-source?"+params).then(r=>r.json());
      assert.ok(dependency.content.includes("rb-audit-test-suite"));
    }
  }
  await assert.rejects(readFile(log+".discovery"),{code:"ENOENT"});
});

test("two app processes respect one running attempt, including during cancellation", {timeout:20000}, async t => {
  const {base, dir, post, launch, log} = await startTestServer(t, {importExamples:false});
  const second = await launch();
  t.after(async () => {
    const closed = once(second.server, "exit");
    second.server.kill();
    await closed;
  });
  const skill = {id:"start", name:"Work", librarySkill:"build", prompt:"Hold until stopped", provider:"codex", usesTools:true};
  const flow = {goal:"Fixture", entry:"start", skills:[skill], edges:[], max:2};
  const {id} = await (await post("/api/sessions",flow)).json();
  const waitFor = async (name, session = id) => {
    for(let i=0;i<250;i++){
      const value=await readFile(path.join(dir,"sessions",session,"workspace",name),"utf8").catch(e=>{if(e.code!=="ENOENT")throw e});
      if(value!==undefined)return value;
      await new Promise(r=>setTimeout(r,20));
    }
    assert.fail("Missing worker marker "+name);
  };
  const attempt = (host,signal) => fetch(host+"/api/step", {method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({session:id,expectedStep:0}),signal});
  const controller = new AbortController();
  const pending = attempt(base,controller.signal).catch(e=>e.name);
  t.after(()=>controller.abort());
  await waitFor("started");
  const descendant = Number(await waitFor("descendant"));
  const other = await (await post("/api/sessions",{...flow,skills:[{...skill,prompt:"Other workspace"}]})).json();
  assert.equal((await post("/api/step",{session:other.id,expectedStep:0})).status,200);
  assert.equal((await attempt(second.base)).status,409);
  controller.abort();
  assert.equal(await pending,"AbortError");
  await waitFor("stopping");
  assert.equal((await attempt(base)).status,409);
  assert.equal((await attempt(second.base)).status,409);
  await waitFor("exited");
  let response;
  for(let i=0;i<100;i++) {
    response=await attempt(second.base);
    if(response.status!==409)break;
    await new Promise(r=>setTimeout(r,30));
  }
  assert.equal(response.status,200);
  if(process.platform!=="win32")assert.throws(()=>process.kill(descendant,0),{code:"ESRCH"});
  const archive=await fetch(base+"/api/sessions/"+id).then(r=>r.json());
  assert.equal(archive.history.length,1);
  assert.equal(archive.failures[0].category,"interrupted");
  assert.equal((await readFile(log,"utf8")).split("Step directions: Hold until stopped").length-1,2);
  if (process.platform === "win32") return;
  const crash = await launch();
  const { id: orphan } = await (await post("/api/sessions", {
    ...flow, skills:[{ ...skill, prompt:"Survive abrupt shutdown" }],
  })).json();
  const request = () => ({session:orphan,expectedStep:0});
  const interrupted = fetch(crash.base+"/api/step", { method:"POST", headers:{"Content-Type":"application/json"},
    body:JSON.stringify(request()) }).catch(() => null);
  await waitFor("orphan-started", orphan);
  const closed = once(crash.server,"close");
  crash.server.kill("SIGKILL");
  await closed;
  await interrupted;
  assert.equal((await post("/api/step",request())).status,409);
  await waitFor("orphan-finished", orphan);
  for (let i = 0; i < 100; i++) {
    response = await post("/api/step",request());
    if (response.status !== 409) break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(response.status,200);
});
