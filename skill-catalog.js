import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";

export const localCodexFlags = ["--disable", "apps", "--disable", "plugins"];

export function codexRequest(cwd, method, params, local = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.CODEX_BIN || "codex", ["app-server", "--listen", "stdio://", ...(local ? localCodexFlags : [])], {
      cwd,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let settled = false;
    const failed = () => finish(new Error("Could not read from the Codex CLI."));
    const timer = setTimeout(failed, 10000);
    const lines = createInterface({ input: child.stdout });
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      child.kill();
      if (error) reject(error);
      else resolve(result);
    }
    function send(message) {
      child.stdin.write(JSON.stringify(message) + "\n");
    }
    child.on("error", failed);
    child.on("exit", failed);
    child.stdin.on("error", failed);
    lines.on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return failed();
      }
      if (message.id === 1 && message.result) {
        send({ method: "initialized" });
        send({ id: 2, method, params });
      } else if (message.id === 2) {
        if (message.error) failed();
        else finish(null, message.result);
      } else if (message.id === 1 && message.error) {
        failed();
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "skill_arcade", version: "1.0" } } });
  });
}

export async function installedSkills(cwd, local = false) {
  const result = await codexRequest(cwd, "skills/list", { cwds: [cwd], forceReload: true }, local);
  const skills = result?.data?.[0]?.skills;
  if (!Array.isArray(skills)) throw Error("Could not load installed skills from Codex.");
  const byPath = new Map();
  for (const skill of skills) {
    if (
      skill.enabled &&
      typeof skill.path === "string" &&
      path.isAbsolute(skill.path) &&
      path.basename(skill.path) === "SKILL.md" &&
      !/[)\r\n]/.test(skill.path) &&
      /^[a-zA-Z0-9_:-]+$/.test(skill.name)
    ) {
      byPath.set(skill.path, {
        name: skill.name,
        description: skill.description ?? "",
        path: skill.path,
      });
    }
  }
  return [...byPath.values()].sort((a, b) => a.name.localeCompare(b.name));
}
