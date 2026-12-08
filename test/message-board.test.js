import assert from "node:assert/strict";
import { test } from "node:test";
import { canvasBoards, validBoards } from "../public/message-board.js";

const skills = [{id:"trials",parallelTrials:true,x:0.2,y:0.4},{id:"later"},{id:"if",kind:"if"}];
const board = {id:"methods",name:"Methods",x:0,y:1,skills:["trials","later"]};
test("boards can connect several skills and each skill can join multiple boards", () => {
  assert.ok(validBoards([board,{...board,id:"checks"}],skills));
  for (const invalid of [{id:"trials"},{id:"../bad"},{skills:["if"]},{skills:["missing"]},{skills:["later","later"]}])
    assert.equal(validBoards([{...board,...invalid}],skills),false);
  assert.deepEqual(canvasBoards({skills,boards:[]}),[]);
  assert.deepEqual(canvasBoards({skills,boards:[board]}),[board]);
});
test("older parallel canvases show the implicit board unless the archived trial ran privately", () => {
  assert.deepEqual(canvasBoards({skills})[0].skills,["trials"]);
  assert.deepEqual(canvasBoards({skills},[{skill:"trials",trials:[{}],files:[]}]),[]);
});

import { boardContexts } from "../message-boards.js";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
test("a later skill receives posts on its own connected boards across execution steps",async t => {
  const dir = await mkdtemp(path.join(tmpdir(),"board-context-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const boards = [board,{...board,id:"private",name:"Other",skills:["trials"]}];
  const sources = ["board-posts/methods.md","board-posts/private.md","trials/step-00001/w/board-posts/methods.md"];
  for (const [i,src] of sources.entries()) {
    const file=path.join(dir,"step-00001","files",src);
    await mkdir(path.dirname(file),{recursive:true});
    await writeFile(file,["public method","private result","worker observation"][i]);
  }
  const history=[{number:1,name:"First",skill:"trials",files:sources,textFiles:sources,trials:[{id:"w"}]}];
  const contexts=await boardContexts(dir,history,boards,"later");
  assert.equal(contexts.length,1);
  assert.match(contexts[0].context,/public method/);
  assert.match(contexts[0].context,/worker observation/);
  assert.doesNotMatch(contexts[0].context,/private result/);
  assert.deepEqual(await boardContexts(dir,history,boards,"unconnected"),[]);
});

import { archivedCanvasBoards } from "../message-boards.js";
test("a paused legacy private run is displayed without a board", async t => {
  const dir = await mkdtemp(path.join(tmpdir(),"private-plan-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const file="research/trial-plan.json";
  const target=path.join(dir,"step-00001","files",file);
  await mkdir(path.dirname(target),{recursive:true});
  await writeFile(target,JSON.stringify({shareFindings:false,trials:[]}));
  const history=[{number:1,skill:"design",next:"trials",textFiles:[file],files:[file]}];
  assert.deepEqual(await archivedCanvasBoards(dir,{skills,entry:"design"},history),[]);
});

import { readConnections, scanGraph } from "../run-connections.js";
import { missingOutputs } from "../public/output-requirements.js";

test("a resumed run builds its missing connection file once and uses the recorded graph", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "skill-graph-resume-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nodes = [
    {id:"check", name:"Check", requiredFiles:[{path:"claim.md",outcome:"pass"}], requireBoardPost:true},
    {id:"message", name:"Note", kind:"prompt-message"},
    {id:"gate", name:"Decision", kind:"if", outcomeSource:"skill"},
    {id:"deliver", name:"Deliver"},
  ];
  const flow = {skills:nodes, entry:"check", boards:[{...board,skills:["check","deliver"]}],
    edges:[["check","message",""],["message","gate",""],["gate","deliver","pass"],["gate","check","retry"]]};
  const snapshot = await readConnections(dir, flow);
  assert.deepEqual(snapshot, JSON.parse(JSON.stringify(scanGraph(flow))));
  const check = snapshot.nodes.check;
  assert.deepEqual(check.branches.map(b => [b.outcome,b.to]), [["pass","deliver"],["retry","check"]]);
  assert.deepEqual(check.requiredFields, ["message","files","nextSkill","outcome"]);
  assert.deepEqual(check.boards[0].members.map(n => n.id), ["check","deliver"]);
  assert.deepEqual(missingOutputs(check.requiredFiles, [], "retry"), []);
  assert.deepEqual(missingOutputs(check.requiredFiles, [], "pass"), ["claim.md"]);
  assert.deepEqual(missingOutputs(check.requiredFiles, [{path:"claim.md"}], "pass"), []);
  assert.deepEqual(await readConnections(dir, {...flow, boards:[]}), snapshot);
});
