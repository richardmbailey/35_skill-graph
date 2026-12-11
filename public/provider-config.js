export const defaultProvider = {
  provider: "codex",
  localAddress: "http://127.0.0.1:1234/v1",
  localModel: "",
};

export const codexLocalProviders = { ollama: "Ollama", lmstudio: "LM Studio" };
export const defaultCodexLocalProvider = "ollama";
export const reasoningEfforts = ["minimal", "low", "medium", "high", "xhigh"];
export const validModelId = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/.test(value);

export function isPromptMessage(node) {
  return node?.kind === "prompt-message";
}

export function isIfBlock(node) {
  return node?.kind === "if";
}

export const reviewResponseModes = { optional: "Optional", required: "Required", none: "Off" };
export const reviewResponseLimit = 10000;
export const rewriteRoute = "rewrite";

export function isHumanReview(node) {
  return node?.kind === "human-review";
}

export function usesSkillOutcome(node) {
  return isIfBlock(node) && node.outcomeSource === "skill";
}

export function usesTestAudit(node) {
  return isIfBlock(node) && !usesSkillOutcome(node);
}

export function validOutcomeLabel(label) {
  return typeof label === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(label);
}

export function isControlBlock(node) {
  return isPromptMessage(node) || isIfBlock(node) || isHumanReview(node);
}

export function isCodexProvider(provider) {
  return provider === "codex" || provider === "codex-local";
}

// tool access and read-only file access both require a Codex runtime.
// Keep the chosen provider intact so the editor can explain incompatible steps.
export function providerProblem(flow) {
  const steps = flow.skills.filter(s => s && !isControlBlock(s));
  const incompatible = steps.filter(s => s.provider === "local" &&
    (usesSkillTools(s) || s.independentReview || s.readWorkspace));
  if (incompatible.length) return "Local model cannot provide file access for " +
    incompatible.map(s => s.name).join(", ") + ". Choose Codex + local model or explicitly select Codex.";
  const inherited = steps.filter(s => s.providerMode !== "custom" &&
    ["local", "codex-local"].includes(flow.providerDefaults?.provider) && s.provider === "codex");
  if (inherited.length) return "These steps would use Codex despite the local default: " +
    inherited.map(s => s.name).join(", ") + ". Check their provider settings.";
}

export function localReviewOnly(flow) {
  return ["local","codex-local"].includes(flow.providerDefaults?.provider) ||
    flow.skills.some(s => !isControlBlock(s) && ["local","codex-local"].includes(s?.provider));
}

export function apiBase(address) {
  const input = String(address ?? "").trim();
  if (!input) throw new Error("Enter the local model server address.");
  let url;
  try {
    url = new URL(input.includes("://") ? input : "http://" + input);
  } catch {
    throw new Error("Enter a valid local model server address.");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Use an HTTP or HTTPS server address without credentials, a query or a fragment.",
    );
  }
  const base = url.pathname
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/, "");
  url.pathname = (base || "/v1") + "/";
  return url.href;
}

export function usesSkillTools(skill) {
  return skill?.usesTools === true || Boolean(skill?.skillPath);
}

export function sessionSkill(skill, defaults) {
  if (isControlBlock(skill)) return skill;
  const choice = skill.providerMode === "custom" ? skill : defaults;
  const provider = choice.provider ?? "codex";
  if (provider === "codex-local") return {
    ...skill,
    provider,
    codexLocalProvider: choice.codexLocalProvider ?? defaultCodexLocalProvider,
    codexLocalModel: choice.codexLocalModel ?? "",
  };
  const codex = provider === "codex" ? {
    model: skill.model || defaults.codexModel || undefined,
    reasoningEffort: skill.reasoningEffort || defaults.reasoningEffort || undefined,
  } : {};
  if (usesSkillTools(skill)) return { ...skill, provider, ...codex };
  return {
    ...skill,
    provider,
    ...codex,
    localAddress: choice.localAddress ?? defaultProvider.localAddress,
    localModel: choice.localModel ?? "",
  };
}
