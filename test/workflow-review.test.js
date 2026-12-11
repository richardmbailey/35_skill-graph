import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { librarySkillBody } from "../skill-definitions.js";
import { reviewWorkflow } from "../workflow-review.js";

const skill = (id, extra = {}) => ({ id, name: id, prompt: "", provider: "codex", librarySkill: "review", ...extra });
const finding = (title, type, node, value) => ({ title, reason: "Reason from the workflow.", edit: { type, node, value } });
const noFindings = () => ({ findings: [] });

function embeddedWorkflow(prompt) {
  return JSON.parse(prompt.slice(prompt.lastIndexOf("\n\nWorkflow under review: ") + "\n\nWorkflow under review: ".length));
}

test("reviews both shipped workflow shapes using their current library instructions and route data", async () => {
  const fixtures = [
    ["five-skill-software/2.json", "rb-create-implementation-plan"],
    ["five-skill-software/17.json", "rb-create-implementation-plan"],
    ["general-research/12.json", "rb-research-question-gate"],
  ];
  for (const [path, librarySkill] of fixtures) {
    const { flow } = JSON.parse(await readFile(new URL("../workflows/" + path, import.meta.url), "utf8"));
    const original = structuredClone(flow);
    const instructions = await librarySkillBody(librarySkill);
    let context;
    const reviewed = await reviewWorkflow(flow, "Assess the workflow operation.", prompt => {
      context = embeddedWorkflow(prompt);
      return noFindings();
    });
    assert.equal(reviewed.notice, undefined);
    assert.deepEqual(reviewed.findings.map(item => item.edit.value[0].path), path.endsWith("/2.json")
      ? ["plan.md", "build-notes.md", "review.md", "test-results.md"] : []);
    assert.ok(reviewed.findings.every(item => item.recommended && item.edit.type === "outputs"));
    assert.equal(reviewed.focus, null);
    assert.deepEqual(flow, original);
    assert.equal(context.goal, "Assess the workflow operation.");
    assert.equal(context.entry, flow.entry);
    const first = context.blocks.find(block => block.id === flow.entry);
    assert.equal(first.skillInstructions, instructions);
    assert.equal(first.directions, flow.skills.find(node => node.id === flow.entry).prompt);
    assert.deepEqual(context.routes.map(route => [route.from, route.to, route.when]), flow.edges.map(edge => edge.slice(0, 3)));
    if (path.startsWith("general-research")) {
      assert.deepEqual(context.visitLimits, flow.visitLimits);
      assert.ok(first.allowedOutputOutcomes.includes("proceed"));
      assert.deepEqual(first.requiredFiles, flow.skills.find(node => node.id === flow.entry).requiredFiles);
    }
  }
});

test("reports ambiguous routing and a removable optional bypass even if Codex is unavailable", async () => {
  const flow = {
    entry: "plan",
    skills: [skill("plan"), skill("test"), skill("deliver"), skill("orphan")],
    edges: [["plan", "test", "Run tests"], ["plan", "deliver", ""], ["test", "deliver", ""]],
  };
  const reviewed = await reviewWorkflow(flow, "Deliver tested work.", () => { throw new Error("Codex unavailable"); });
  assert.match(reviewed.notice, /Codex could not/);
  assert.ok(reviewed.findings.some(({ title }) => title.includes("unreachable")));
  assert.ok(reviewed.findings.some(({ title }) => title.includes("Clarify the routes")));
  assert.deepEqual(reviewed.findings.flatMap(({ edit }) => edit ?? []), [
    { type: "removeRoute", node: "plan", value: "deliver" },
  ]);
  const intentional = { ...flow, edges: flow.edges.map(edge => edge[0] === "plan" && edge[1] === "deliver"
    ? ["plan", "deliver", "Deliver documentation-only changes"] : edge) };
  assert.ok((await reviewWorkflow(intentional, "", noFindings)).findings.every(item => !item.edit));
});

test("mixed workflows keep canvas checks but never send the review to Codex", async () => {
  let calls = 0;
  const flow = { entry: "first", skills: [skill("first"), skill("deliver", { provider: "local" })], edges: [] };
  const result = await reviewWorkflow(flow, "Private brief", () => {
    calls++;
    return { findings: [finding("Enable unavailable tools", "readWorkspace", "deliver", true)] };
  });
  assert.equal(calls, 0);
  assert.match(result.notice, /Local checks only/);
  assert.ok(result.findings.some(item => item.title.includes("unreachable")));
  assert.ok(result.findings.every(item => !item.edit));
});

test("validates concrete directions, required files and read-only access, discarding invalid edits", async () => {
  const flow = {
    entry: "prepare",
    skills: [
      skill("prepare", { prompt: "Return draft.md.", requiredFiles: [{ path: "draft.md" }] }),
      skill("handoff", { kind: "prompt-message" }),
      skill("gate", { kind: "if", outcomeSource: "skill" }),
      skill("deliver", { independentReview: true }),
      skill("retry", { usesTools: true }),
    ],
    edges: [["prepare", "handoff", ""], ["handoff", "gate", ""], ["gate", "deliver", "ready"],
      ["gate", "retry", "blocked"], ["retry", "prepare", ""]],
  };
  const directions = finding("Explain the trial inputs", "directions", "prepare", "Return draft.md with a list of the trial inputs.");
  const outputs = finding("Require the evidence record", "outputs", "prepare", [
    { path: "draft.md", outcome: null }, { path: "notes/evidence.md", outcome: "ready" },
  ]);
  const readWorkspace = finding("Read the evidence files", "readWorkspace", "prepare", true);
  const result = await reviewWorkflow(flow, "", () => ({ findings: [
    directions, outputs, readWorkspace,
    finding("Change unknown block", "directions", "deleted", "New directions"),
    finding("Replace unchanged directions", "directions", "prepare", "  Return draft.md.  "),
    finding("Change an If prompt", "directions", "gate", "New directions"),
    finding("Use a bad path", "outputs", "prepare", [{ path: "draft.md" }, { path: "../outside" }]),
    finding("Use a bad outcome", "outputs", "prepare", [{ path: "draft.md" }, { path: "evidence.md", outcome: "no-route" }]),
    finding("Drop existing output", "outputs", "prepare", [{ path: "evidence.md" }]),
    finding("Enable redundant access for a fresh reviewer", "readWorkspace", "deliver", true),
    finding("Change a native skill’s access", "readWorkspace", "retry", true),
    finding("Remove the outcome branch", "removeRoute", "gate", "retry"),
    finding("Use an unrecognised operation", "provider", "prepare", "codex"),
  ] }));
  assert.deepEqual(result.findings, [directions, {
    ...outputs, edit: { ...outputs.edit, value: [{ path: "draft.md" }, { path: "notes/evidence.md", outcome: "ready" }] },
  }, readWorkspace]);
});

test("keeps a direct route required to transmit a skill outcome and detects missing outcome producers", async () => {
  const flow = {
    entry: "start",
    skills: [skill("start"), skill("stage"), skill("check", { kind: "if", outcomeSource: "skill" }), skill("done"),
      skill("stop"), skill("review", { kind: "human-review" })],
    edges: [["start", "check", ""], ["start", "stage", "Prepare again"], ["stage", "check", ""],
      ["check", "done", "pass"], ["check", "stop", "fail"], ["stage", "review", "Ask the user"], ["review", "check", ""]],
  };
  const result = await reviewWorkflow(flow, "", () => ({ findings: [
    finding("Remove the short path", "removeRoute", "start", "check"),
  ] }));
  assert.match(result.notice, /did not return any valid findings/);
  assert.ok(result.findings.some(({ title }) => title.includes("without a skill outcome")));
  assert.ok(result.findings.every(item => !item.edit));
});

test("suggests only bypass removals that can be applied together", async () => {
  const flow = {
    entry: "start",
    skills: [skill("start"), skill("left"), skill("right"), skill("finish")],
    edges: [["start", "left", ""], ["start", "right", ""], ["left", "right", ""],
      ["right", "left", "Revisit"], ["right", "finish", "Complete"]],
  };
  const { findings } = await reviewWorkflow(flow, "", noFindings);
  assert.deepEqual(findings.flatMap(({ edit }) => edit ?? []), [{ type: "removeRoute", node: "start", value: "left" }]);
});

test("handles a malformed model reply and never reads an externally supplied source path", async () => {
  const flow = { entry: "legacy", skills: [skill("legacy", {
    skillPath: "/etc/hosts", librarySkill: "../../etc", localAddress: "http://127.0.0.1:9911/private",
  })], edges: [] };
  let sent;
  const result = await reviewWorkflow(flow, "", prompt => {
    sent = prompt;
    return { findings: "bad reply" };
  });
  assert.match(result.notice, /could not complete/);
  assert.equal(embeddedWorkflow(sent).blocks[0].skillInstructions, null);
  assert.ok(!sent.includes("/etc/hosts"));
  assert.ok(!sent.includes("9911"));
});

test("only explicit file handoffs are bundled, and a model cannot promote its edit into the bundle", async () => {
  const change = {...finding("Read the original", "readWorkspace", "b", true), recommended:true,
    userQuestion:"Should the reviewer be able to inspect the original files?"};
  for (const [write, read, count] of [
    ["Write report.md.", "Read report.md.", 1],
    ["Write report.md if requested.", "Read report.md.", 0],
    ["If the tests fail, gather evidence. Write report.md.", "Read report.md.", 0],
    ["Write report.md.", "Read report.md if available.", 0],
    ["Write report.md.", "Read data.md.", 0],
  ]) {
    const flow = {entry:"a",skills:[skill("a",{prompt:write}),skill("b",{prompt:read})],edges:[["a","b",""]]};
    const result = await reviewWorkflow(flow, "", () => ({findings:[change]}));
    assert.equal(result.findings.filter(item => item.recommended).length, count);
    const decision = result.findings[result.focus];
    assert.equal(decision.userQuestion,change.userQuestion);
    assert.equal(decision.recommended,undefined);
    if (count) {
      flow.skills[0].requiredFiles = result.findings[0].edit.value;
      assert.deepEqual((await reviewWorkflow(flow,"",noFindings)).findings,[]);
    }
  }
});

test("proposes conditions together for each decision and preserves existing routes and actions", async () => {
  const { applyRouteConditions } = await import("../public/workflow-routes.js");
  const flow = { entry: "assess", skills: [
    skill("assess"), skill("prepare"), skill("choose", {kind:"human-review"}),
    skill("gate", {kind:"if", outcomeSource:"skill"}), skill("fix"), skill("done"),
    skill("message", {kind:"prompt-message"}), skill("audit", {kind:"if"}),
  ], edges: [
    ["assess","prepare",""], ["assess","choose",""], ["prepare","choose",""],
    ["choose","fix","","rewrite"], ["choose","gate","Accept the draft"],
    ["fix","gate",""], ["gate","message",""], ["gate","done",""],
    ["message","audit",""], ["audit","fix","pass"], ["audit","done","fail"],
  ], boards:[{id:"updates", skills:["assess","fix"]}] };
  const original = structuredClone(flow);
  const group = (node, pairs) => ({ node, conditions: pairs.map(([to, when]) => ({ to, when })) });
  const proposals = [
    group("assess", [["prepare","Evidence needs preparation"],["choose","Evidence is ready"]]),
    group("choose", [["fix","Revise with my feedback"]]),
    group("gate", [["message","ready_for_audit"],["done","complete"]]),
    group("audit", [["fix","fail"],["done","pass"]]),
  ];
  const reviewed = await reviewWorkflow(flow, "Deliver a reviewed result.", prompt => {
    assert.deepEqual(embeddedWorkflow(prompt).decisions.map(item => item.node), proposals.map(item => item.node));
    return { findings:[], routeConditions:proposals };
  });
  const edits = reviewed.findings.flatMap(item => item.edit ?? []);
  assert.deepEqual(edits, proposals.map(({node,conditions}) => ({type:"routeConditions",node,value:conditions})));
  assert.deepEqual(flow,original);
  const updated = edits.reduce((edges, edit) => applyRouteConditions(edges, edit.node, edit.value),flow.edges);
  assert.deepEqual(updated.filter(([from]) => from === "choose"), [
    ["choose","fix","Revise with my feedback","rewrite"], ["choose","gate","Accept the draft"],
  ]);
  assert.equal(updated.length,original.edges.length);
  assert.deepEqual(updated.at(-1),["audit","done","pass"]);
});

test("discards partial, conflicting or inapplicable arrow suggestions as a group", async () => {
  const { validatedRouteConditions } = await import("../public/workflow-routes.js");
  const node = skill("from");
  const routes = [["from","a",""],["from","b",""]];
  const pair = (a,b) => [{to:"a",when:a},{to:"b",when:b}];
  for (const value of [[], pair("A","a"), pair("First"," "), pair("First","Second").slice(1),
    [{to:"a",when:"First"},{to:"unknown",when:"Second"}], [{to:"a",when:"A"},{to:"a",when:"B"}]]) {
    assert.equal(validatedRouteConditions(node,routes,value),undefined);
  }
  assert.equal(validatedRouteConditions(node,[routes[0],["from","b","Existing"]],pair("A","Replace")),undefined);
  assert.equal(validatedRouteConditions({...node,kind:"if",outcomeSource:"skill"},routes,pair("Needs review","done")),undefined);
  assert.equal(validatedRouteConditions({...node,kind:"if"},routes,pair("accepted","rejected")),undefined);
  assert.equal(validatedRouteConditions({...node,kind:"human-review"},routes,pair("A".repeat(101),"B")),undefined);
  for (const kind of ["prompt-message","if","human-review",undefined]) {
    assert.equal(validatedRouteConditions({...node,kind},routes.slice(0,1),[{to:"a",when:"Always"}]),undefined);
  }
});
