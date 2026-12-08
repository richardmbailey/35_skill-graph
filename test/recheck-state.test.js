import assert from "node:assert/strict";
import test from "node:test";
import {incomingHandoff, previousRechecks, routeRechecks} from "../handoffs.js";

test("changing a previously reviewed input reopens exactly its check, even after first-pass acceptance", () => {
  const nodes = new Map(["author","review","amend","other"].map(id => [id,{id, prompt:""}]));
  const flow = {edges:[["author","review",""],["review","author","repair"],["review","amend","accept"],["amend","other",""]]};
  const history = [];
  const save = (skill,next,inputs = [],changed = []) => {
    const step = {skill,number:history.length + 1, next};
    step.handoff = routeRechecks(flow,nodes,history,step,next,
      {inputs,rechecks:previousRechecks(flow,nodes,history)},changed);
    history.push(step);
    return step.handoff;
  };
  save("author","review");
  save("review","amend",[{path:"draft.md",step:1}]);
  assert.deepEqual(save("amend","other",[],["unrelated.md"]).pending,[]);
  const change = save("other",null,[],["draft.md"]);
  assert.deepEqual(change.pending,[{reviewer:"review",gate:"review",target:"other",sourceStep:2,requestedAt:4,changed:["draft.md"]}]);
  const files = [{path:"draft.md",step:4},{path:"old.md",step:1}];
  const next = incomingHandoff(nodes,[...history,{skill:"amend",number:5}],nodes.get("review"),files,change.pending);
  assert.deepEqual(next.inputs,[{path:"draft.md",step:4}]);
});

test("a repeated request through a separate revision step stays open until a later forward decision", () => {
  const nodes = new Map(["draft","review","edit","finish"].map(id => [id,{id,prompt:""}]));
  const flow = {edges:[["draft","review",""],["review","edit","revise"],["review","finish","accept"],["edit","review",""]]};
  const steps = [];
  for (const [skill,next] of [["draft","review"],["review","edit"],["edit","review"],["review","edit"],["edit","review"],["review","finish"]]) {
    const record = {skill,next,number:steps.length+1};
    record.handoff = routeRechecks(flow,nodes,steps,record,next,{rechecks:previousRechecks(flow,nodes,steps),inputs:[]});
    steps.push(record);
  }
  assert.equal(steps[3].handoff.pending[0].requestedAt,4);
  assert.deepEqual(steps[3].handoff.completed,[]);
  assert.equal(steps[5].handoff.completed[0].requestedAt,4);
  assert.deepEqual(steps[5].handoff.pending,[]);
  assert.deepEqual(previousRechecks(flow,nodes,steps.slice(0,4).map(({handoff,...old})=>old)),steps[3].handoff.pending);
});

test("a waiting reviewer receives every changed input and an earlier handoff stays immutable", () => {
  const nodes = new Map([["review",{id:"review",independentReview:true}],["amend",{id:"amend"}]]);
  const check = {reviewer:"review",gate:"review",sourceStep:1};
  const history = [{skill:"review",number:1,handoff:{assessment:check, inputs:[{path:"data"},{path:"method"}]}}];
  let pending = [];
  for (const file of ["data","method"]) {
    const record = {skill:"amend",number:history.length+1};
    record.handoff = routeRechecks({edges:[]},nodes,history,record,null,{rechecks:pending,inputs:[]},[file]);
    pending = record.handoff.pending;
    history.push(record);
  }
  assert.deepEqual(history[1].handoff.pending[0].changed,["data"]);
  assert.deepEqual(pending[0].changed,["data","method"]);
});
