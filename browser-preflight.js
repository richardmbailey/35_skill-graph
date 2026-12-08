import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { isolatedManifest, runIsolatedTests } from "./isolated-tests.js";

const marker = "skill-graph-browser-ready";
export const workspaceSandboxConfig = [
  "-c", "sandbox_workspace_write.network_access=false",
  "-c", "sandbox_workspace_write.writable_roots=[]",
];

async function checkIsolatedBrowser(signal) {
  const runner = "isolated";
  if (!process.env.SKILL_GRAPH_ISOLATED_TEST_IMAGE)
    return { runner, status: "unavailable", message: "Browser check unavailable. On macOS, configure the isolated test runner to check Chromium. See “Isolated live tests” in the README." };

  const entry = "browser-preflight.cjs";
  const content = `const { test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
test("render a local page", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent("<p id='result'></p><script>document.querySelector('p').textContent = 'ready'</script>");
    assert.equal(await page.locator("#result").innerText(), "ready");
    console.log("${marker}");
  } finally {
    await browser.close();
  }
});`;
  const result = await runIsolatedTests([
    { path: isolatedManifest, encoding: "utf8", content: JSON.stringify({entry, files: [entry]}) },
    { path: entry, encoding: "utf8", content },
  ], signal);
  const identity = {runner, image: result.image};
  if (result.status === "passed" && result.output.includes(marker))
    return {...identity, status: "passed", message: "Chromium rendered a local page in the isolated Docker test runner. Use that runner for browser tests."};
  if (result.status === "blocked")
    return {...identity, status: "unavailable", message: "Isolated browser check unavailable. " + result.message};
  return {...identity, status: "failed", message: "Chromium did not confirm rendering the test page in the isolated Docker test runner."};
}

export async function checkBrowser(workspace, signal, platform = process.platform) {
  if (platform === "darwin" && !process.env.SKILL_GRAPH_CHROME_BIN)
    return checkIsolatedBrowser(signal);
  return {runner: "codex", ...await checkCodexBrowser(workspace, signal)};
}

async function checkCodexBrowser(workspace, signal) {
  const candidates = process.env.SKILL_GRAPH_CHROME_BIN
    ? [process.env.SKILL_GRAPH_CHROME_BIN]
    : [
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
      let launchError;
      child.on("error", error => { launchError = error; });
      child.on("close", (code, exitSignal) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (interrupted) resolve({ status: "cancelled", message: "Browser launch check cancelled." });
        else if (timedOut) resolve({ status: "failed", message: "Chrome did not finish the launch check within 12 seconds in the Codex workspace sandbox." });
        else if (code === 0 && output.includes(`<p>${marker}</p>`))
          resolve({ status: "passed", message: "Chrome loaded a test page in the Codex workspace sandbox." });
        else if (launchError) resolve({ status: "unavailable", message: "Could not start Codex for the browser check (" + (launchError.code || "launch error") + "). Check the Codex CLI installation." });
        else resolve({ status: "failed", message: "Chrome did not confirm loading the page in the Codex workspace sandbox (" + (exitSignal || "exit " + code) + ")." });
      });
    });
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
