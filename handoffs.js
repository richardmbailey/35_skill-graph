// Step numbers identify immutable versions in the run archive. Skills and their
// on-disk packages never need to know how the graph passes work between them.
import { downstreamOutcomeRoutes } from "./public/workflow-routes.js";
import { isControlBlock, isHumanReview, isIfBlock, usesSkillOutcome, usesTestAudit } from "./public/provider-config.js";

export const shareableFile = file => !file.startsWith("board-posts/") &&
  !/^trials\/[^/]+\/[^/]+\/board-posts\//.test(file) && !/^trials\/[^/]+\/[^/]+\/board-note\.md$/.test(file);

function upstream(nodes, history) {
  return history.findLast(step => !isControlBlock(nodes.get(step.skill)) || isHumanReview(nodes.get(step.skill)));
}

export function incomingHandoff(nodes, history, skill, artifacts, pending) {
  const last = history.at(-1);
  const source = upstream(nodes, history);
  const owners = new Set([source?.number]);
  if (source?.humanReview) {
    const reviewed = history.findLast(step => !isControlBlock(nodes.get(step.skill)));
    if (reviewed) owners.add(reviewed.number);
  }
  const revised = new Set();
  for (const check of pending) {
    if (![check.target, check.reviewer].includes(skill.id)) continue;
    owners.add(check.sourceStep);
    for (const file of check.changed ?? []) revised.add(file);
  }
  const inputs = artifacts.filter(file => owners.has(file.step) || revised.has(file.path) || skill.prompt.includes(file.path))
    .map(({path, step}) => ({path, step}));
  return {
    ...(last && {from: last.skill, fromStep: last.number}),
    ...(source && {source: source.skill, sourceStep: source.number}),
    inputs, rechecks: pending,
  };
}

// Follow single-exit connectors or a new revision step to the first node whose
// position in the executed route is known. A join on the forward path is common.
function returnsToEarlierStep(flow, history, owner, next) {
  const firstVisits = new Map();
  for (const step of history) if (!firstVisits.has(step.skill)) firstVisits.set(step.skill, step.number);
  const visited = new Set();
  while (next && !visited.has(next)) {
    if (firstVisits.has(next) && firstVisits.get(next) <= firstVisits.get(owner)) return true;
    visited.add(next);
    const routes = flow.edges.filter(([from]) => from === next);
    next = routes.length === 1 ? routes[0][1] : null;
  }
  return false;
}

export function routeRechecks(flow, nodes, history, record, chosen, handoff, changedFiles = []) {
  let pending = [...handoff.rechecks];
  const completed = [];
  const skill = nodes.get(record.skill);
  const routes = flow.edges.filter(([from]) => from === skill.id);
  const source = usesSkillOutcome(skill) ? upstream(nodes, history) : record;
  const isDecision = routes.length > 1 || skill.independentReview || isHumanReview(skill) || isIfBlock(skill);
  let assessment;
  if (isDecision && source && !record.outcomeRecovery && !record.visitLimit) {
    const previous = pending.filter(item => item.gate === skill.id);
    const visited = [...history, record];
    const returns = chosen && returnsToEarlierStep(flow, visited, source.skill, chosen);
    // An outcome block records its producing agent's assessment. Wait for that
    // routed outcome before calling a fresh review complete.
    const feedsOutcome = !isControlBlock(skill) && routes.length === 1 &&
      downstreamOutcomeRoutes([{id: routes[0][1]}], nodes, flow.edges).length > 0;
    if (!feedsOutcome && (nodes.get(source.skill)?.independentReview || usesTestAudit(skill) || isHumanReview(skill) ||
        routes.some(([, next]) => returnsToEarlierStep(flow, visited, source.skill, next)))) {
      assessment = {reviewer: source.skill, gate: skill.id, sourceStep: source.number};
    }
    if (returns) {
      pending = pending.filter(item => item.gate !== skill.id);
      pending.push({requestedAt: record.number, reviewer: source.skill, gate: skill.id, target: chosen, sourceStep: source.number});
    } else if (previous.length && !record.stopReason && !(record.auditDecision?.outcome === "fail")) {
      pending = pending.filter(item => item.gate !== skill.id);
      completed.push(...previous);
    }
  }

  // An accepted review can become stale without taking a labelled repair edge.
  // Only invalidate reviews that actually received a version of the changed file.
  const changed = new Set(changedFiles);
  if (changed.size) {
    const seen = new Set();
    const currentChecks = new Map(pending.map(item => [item.gate, item]));
    for (let i = history.length - 1; i >= 0; i--) {
      const check = history[i].handoff?.assessment;
      if (!check || seen.has(check.gate)) continue;
      seen.add(check.gate);
      if (check.reviewer === record.skill || check.gate === record.skill) continue;
      const inputs = history[check.sourceStep - 1]?.handoff?.inputs ?? [];
      const stale = inputs.filter(file => changed.has(file.path));
      if (!stale.length) continue;
      const open = currentChecks.get(check.gate);
      const paths = stale.map(file => file.path);
      if (!open) {
        pending.push({...check, requestedAt: record.number, target: record.skill, changed: paths});
      } else if (open.changed) {
        // Preserve the originating request and include further inputs replaced
        // while that check is still waiting. Earlier step records stay immutable.
        pending = pending.map(item => item === open
          ? {...open, changed: [...new Set([...open.changed, ...paths])]} : item);
      }
    }
  }
  return {...handoff, ...(assessment && {assessment}), completed, pending};
}

export function previousRechecks(flow, nodes, history) {
  if (!history.length) return [];
  if (history.at(-1).handoff) return history.at(-1).handoff.pending;
  // A user may resume a session begun on an earlier version of Skill-graph.
  let pending = [];
  const prior = [];
  for (const record of history) {
    pending = routeRechecks(flow, nodes, prior, record, record.next, {rechecks:pending}).pending;
    prior.push(record);
  }
  return pending;
}

export function recheckDirections(handoff, nodes, history, independent = false) {
  if (!handoff.rechecks.length) return "";
  const lines = handoff.rechecks.map(check => {
    const source = history.find(step => step.number === check.sourceStep);
    const name = nodes.get(check.reviewer).name;
    const reason = check.changed ? "Revised inputs: " + check.changed.join(", ") :
      "Revision requested at step " + check.requestedAt + ".";
    const finding = !independent && source ? " Finding: " + source.message.slice(0, 1400) : "";
    return name + " (previous assessment at step " + check.sourceStep + "). " + reason + finding;
  });
  return ["Rechecks outstanding for this revision", ...lines,
    "Use the current evidence for your assigned part. On reassessment, identify what changed, what you checked again, and any issue still open."].join("\n");
}
