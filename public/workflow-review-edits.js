import { applyRouteConditions } from "./workflow-routes.js";

export function applyWorkflowReviewEdits(flow, edits) {
  for (const { type, node, value } of edits) {
    if (type === "routeConditions") {
      flow.edges = applyRouteConditions(flow.edges, node, value);
      continue;
    }
    if (type === "removeRoute") {
      flow.edges = flow.edges.filter(([from, to]) => from !== node || to !== value);
      continue;
    }
    const skill = flow.skills.find(({ id }) => id === node);
    if (type === "directions") skill.prompt = value;
    if (type === "outputs") {
      if (value.length) skill.requiredFiles = value;
      else delete skill.requiredFiles;
    }
    if (type === "readWorkspace") skill.readWorkspace = true;
  }
}

export async function persistReviewedWorkflow(draft, edits, publish) {
  let saved;
  try {
    saved = await publish();
  } catch (error) {
    if (error.category === "workflow-revision") applyWorkflowReviewEdits(draft, edits);
    throw error;
  }
  applyWorkflowReviewEdits(draft, edits);
  return saved;
}
