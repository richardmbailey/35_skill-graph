export const defaultProvider = {
  provider: "codex",
  localAddress: "http://127.0.0.1:1234/v1",
  localModel: "",
};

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

export function sessionAgent(agent, defaults) {
  const choice = agent.providerMode === "custom" ? agent : defaults;
  return {
    ...agent,
    provider: choice.provider ?? "codex",
    localAddress: choice.localAddress ?? defaultProvider.localAddress,
    localModel: choice.localModel ?? "",
  };
}
