import { codexLocalProviders } from "./provider-config.js";

export function promptDetails({ session, number }) {
  const details = document.createElement("details");
  details.className = "prompt-details";
  const summary = document.createElement("summary");
  summary.textContent = "View prompt";
  const body = document.createElement("div");
  body.className = "prompt-detail-body";
  details.append(summary, body);
  function section(label, content) {
    const title = document.createElement("p");
    title.textContent = label;
    const pre = document.createElement("pre");
    pre.textContent = content;
    body.append(title, pre);
  }
  let request = 0;
  async function refresh() {
    if (!details.open) return;
    const current = ++request;
    body.textContent = "Loading recorded prompt…";
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session)}/prompts/${number}`);
      if (!response.ok) throw Error("Could not load the recorded prompt.");
      const { prompts } = await response.json();
      if (current !== request) return;
      body.replaceChildren();
      if (!prompts.length) body.textContent = "No prompt was recorded for this turn.";
      for (const [index, prompt] of prompts.entries()) {
        const label = document.createElement("p");
        label.textContent = prompt.participant ?? (prompts.length > 1 ? "Attempt " + (index + 1) : "");
        if (label.textContent) body.append(label);
        const provider = prompt.provider === "codex-local"
          ? `Codex via ${codexLocalProviders[prompt.codexLocalProvider]} (${prompt.codexLocalModel})`
          : prompt.provider === "codex" ? ["Codex", prompt.model, prompt.reasoningEffort && prompt.reasoningEffort + " reasoning"].filter(Boolean).join(" · ")
            : prompt.model ?? "the local model";
        for (const { role, content } of prompt.messages) section(`${role === "system" ? "System" : "User"} message sent to ${provider}`, content);
        for (const text of prompt.invokedSkills ?? []) section("Invoked skill text recorded by Codex", text);
        if (prompt.rejectedReply) section("Rejected response · " + prompt.rejection, JSON.stringify(prompt.rejectedReply, null, 2));
        if (prompt.skillFile) section("Skill file at invocation · " + prompt.skillFile.path, prompt.skillFile.content);
      }
    } catch (error) {
      if (current === request) body.textContent = error.message;
    }
  }
  details.ontoggle = refresh;
  return { details, refresh };
}
