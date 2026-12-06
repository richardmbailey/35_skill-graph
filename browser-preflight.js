import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

const marker = "skill-graph-browser-ready";
export const workspaceSandboxConfig = [
  "-c", "sandbox_workspace_write.network_access=false",
  "-c", "sandbox_workspace_write.writable_roots=[]",
];

export async function checkBrowser(workspace, signal) {
  const candidates = process.env.SKILL_GRAPH_CHROME_BIN
    ? [process.env.SKILL_GRAPH_CHROME_BIN]
    : [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
    ];
  let browser;
  for (const candidate of candidates) {
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) {
      browser = candidate;
      break;
    }
  }
  if (!browser) return { status: "unavailable", message: "Chrome or Chromium was not found. Set SKILL_GRAPH_CHROME_BIN to an installed browser." };
  await mkdir(workspace, { recursive: true });
  const profile = await mkdtemp(path.join(workspace, ".browser-preflight-"));
  try {
    const args = [
      "sandbox", "-c", 'sandbox_mode="workspace-write"', ...workspaceSandboxConfig, "--",
      browser, "--headless", "--no-first-run", "--disable-background-networking",
      "--user-data-dir=" + profile, "--dump-dom", "data:text/html,<p>" + marker + "</p>",
    ];
    return await new Promise((resolve) => {
      const grouped = process.platform !== "win32";
      const child = spawn(process.env.CODEX_BIN || "codex", args, {
        cwd: workspace,
        detached: grouped,
        stdio: ["ignore", "pipe", "ignore"],
      });
      let output = "", interrupted = false, timedOut = false;
      function stop() {
        if (!child.pid) return;
        try { process.kill(grouped ? -child.pid : child.pid, "SIGKILL"); }
        catch (error) { if (error.code !== "ESRCH") child.kill(); }
      }
      const timer = setTimeout(() => { timedOut = true; stop(); }, 12000);
      const abort = () => { interrupted = true; stop(); };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      child.stdout.on("data", (chunk) => { output = (output + chunk).slice(-4096); });
      child.on("error", () => {});
      child.on("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (interrupted) resolve({ status: "cancelled", message: "Browser launch check cancelled." });
        else if (timedOut) resolve({ status: "failed", message: "Chrome did not finish the launch check within 12 seconds in the Codex workspace sandbox." });
        else if (code === 0 && output.includes(`<p>${marker}</p>`))
          resolve({ status: "passed", message: "Chrome loaded a test page in the Codex workspace sandbox." });
        else resolve({ status: "failed", message: "Chrome could not load a test page in the Codex workspace sandbox. Use browser evidence from a working runner if this task requires it." });
      });
    });
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
