export const defaultProvider = {
  provider: "codex",
  localAddress: "http://127.0.0.1:1234/v1",
  localModel: "",
};

export const codexLocalProviders = { ollama: "Ollama", lmstudio: "LM Studio" };
export const defaultCodexLocalProvider = "ollama";

export function isPromptMessage(node) {
  return node?.kind === "prompt-message";
}

export function isIfBlock(node) {
  return node?.kind === "if";
}

export const reviewResponseModes = { optional: "Optional", required: "Required", none: "Off" };
export const reviewResponseLimit = 10000;

export function isHumanReview(node) {
  return node?.kind === "human-review";
}

export function usesSkillOutcome(node) {
  return isIfBlock(node) && node.outcomeSource === "skill";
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

export function skillProvider(provider, installed) {
  return installed && provider === "local" ? "codex" : provider;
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

export function sessionSkill(skill, defaults) {
  if (isControlBlock(skill)) return skill;
  const choice = skill.providerMode === "custom" ? skill : defaults;
  const provider = skillProvider(choice.provider ?? "codex", Boolean(skill.skillPath));
  if (provider === "codex-local") return {
    ...skill,
    provider,
    codexLocalProvider: choice.codexLocalProvider ?? defaultCodexLocalProvider,
    codexLocalModel: choice.codexLocalModel ?? "",
  };
  if (skill.skillPath) return { ...skill, provider };
  return {
    ...skill,
    provider,
    localAddress: choice.localAddress ?? defaultProvider.localAddress,
    localModel: choice.localModel ?? "",
  };
}
