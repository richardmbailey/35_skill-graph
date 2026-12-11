import { isHumanReview, isPromptMessage, usesSkillOutcome, usesTestAudit, validOutcomeLabel } from "./provider-config.js";

export function downstreamOutcomeRoutes(routes, nodes, edges) {
  const outcomes = new Map();
  for (const { id } of routes) {
    let target = id;
    const seen = new Set();
    while (isPromptMessage(nodes.get(target)) && !seen.has(target)) {
      seen.add(target);
      target = edges.find(([from]) => from === target)?.[1];
    }
    if (usesSkillOutcome(nodes.get(target))) {
      for (const [from, to, outcome] of edges) {
        if (from === target) outcomes.set(JSON.stringify([from, to, outcome]), { gate: from, outcome, to, name: nodes.get(to).name });
      }
    }
  }
  return [...outcomes.values()];
}

// A connection to a board is membership, and an ordinary step with one exit always
// continues. Only decisions with distinct destinations need suggested conditions.
export function routeConditionRequest(skill, edges) {
  const routes = edges.filter(([from]) => from === skill.id);
  if (isPromptMessage(skill) || routes.length < 2 || new Set(routes.map(edge => edge[1])).size !== routes.length) return;
  const audit = usesTestAudit(skill);
  if (audit && routes.length !== 2) return;
  const targets = routes.filter(edge => audit || !edge[2].trim()).map(edge => edge[1]);
  if (!targets.length) return;
  return {
    kind: audit ? "audit" : usesSkillOutcome(skill) ? "outcome" : isHumanReview(skill) ? "human" : "skill",
    targets,
  };
}

export function validatedRouteConditions(skill, edges, changes) {
  const request = routeConditionRequest(skill, edges);
  if (!request || !Array.isArray(changes) || changes.length !== request.targets.length) return;
  const labels = new Map();
  for (const item of changes) {
    if (!item || !request.targets.includes(item.to) || labels.has(item.to) || typeof item.when !== "string") return;
    const label = item.when.trim();
    if (!label || label.length > (request.kind === "human" ? 100 : 500) || /[\x00-\x1f\x7f]/.test(label)) return;
    if (request.kind === "outcome" && !validOutcomeLabel(label)) return;
    if (request.kind === "audit" && !["pass", "fail"].includes(label)) return;
    labels.set(item.to, label);
  }
  const routes = edges.filter(([from]) => from === skill.id);
  const result = routes.map(([, to, old]) => labels.get(to) ?? old.trim());
  if (new Set(result.map(label => label.toLowerCase())).size !== routes.length ||
      (request.kind === "outcome" && !result.every(validOutcomeLabel)) ||
      !routes.some(([, to, old]) => labels.has(to) && labels.get(to) !== old)) return;
  return request.targets.map(to => ({ to, when: labels.get(to) }));
}

export function applyRouteConditions(edges, node, changes) {
  const labels = new Map(changes.map(({ to, when }) => [to, when]));
  return edges.map(edge => edge[0] === node && labels.has(edge[1])
    ? [edge[0], edge[1], labels.get(edge[1]), ...edge.slice(3)] : edge);
}

// Limits count published steps. When an attempt fails, its saved worker results
// still belong to that same step and can be reused on Resume.
export function visitCounts(flow, history) {
  return (flow.visitLimits ?? []).map(limit => ({
    ...limit, used: history.filter(step => limit.steps.includes(step.skill)).length,
  }));
}

export function visitLimitProblem(flow, nodes, checkRoutes = true) {
  if (flow.visitLimits === undefined) return;
  const seen = new Set();
  if (!Array.isArray(flow.visitLimits)) return "Invalid workflow limits.";
  for (const limit of flow.visitLimits) {
    if (!limit || typeof limit.name !== "string" || !limit.name.trim() ||
        !Number.isInteger(limit.ceiling) || limit.ceiling < 1 || limit.ceiling > 1000 ||
        !Number.isInteger(limit.max) || limit.max < 0 || limit.max > limit.ceiling ||
        !Array.isArray(limit.steps) || !limit.steps.length ||
        limit.steps.some(id => !nodes.has(id) || seen.has(id) || id === limit.report))
      return "Check the workflow limits in App options.";
    for (const id of limit.steps) seen.add(id);
    if (!checkRoutes) continue;
    if (!nodes.has(limit.report) || limit.steps.includes(flow.entry)) return "Restore the reporting route for " + limit.name + ".";
    for (const [from, to] of flow.edges) {
      if (limit.steps.includes(to) && (!usesSkillOutcome(nodes.get(from)) ||
          !flow.edges.some(edge => edge[0] === from && edge[1] === limit.report)))
        return "Connect the skill outcome block to the reporting step for " + limit.name + ".";
    }
  }
}
