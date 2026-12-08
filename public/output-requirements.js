import { validOutcomeLabel } from "./provider-config.js";

export function validArtifactPath(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 400 &&
    name.split("/").every(part => part && part !== "." && part !== ".." &&
      part.length <= 140 && !/[\\:*?"<>|\x00-\x1f]/.test(part));
}

export function validOutputRequirements(files) {
  return Array.isArray(files) && files.length <= 64 && files.every(file =>
    file && validArtifactPath(file.path) && file.path !== "board-posts" && !file.path.startsWith("board-posts/") &&
    (file.outcome === undefined || validOutcomeLabel(file.outcome)));
}

export function missingOutputs(requirements, files, outcome) {
  const returned = new Set(files.map(file => file?.path));
  return requirements.filter(file => (!file.outcome || file.outcome === outcome) && !returned.has(file.path))
    .map(file => file.path);
}
