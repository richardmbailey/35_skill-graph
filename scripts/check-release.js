import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
assert.equal(lock.version, version);
assert.equal(lock.packages[""].version, version);
const tags = process.argv[2] ? [process.argv[2]] :
  execFileSync("git", ["tag", "--points-at", "HEAD"], {encoding: "utf8"}).trim().split("\n");
assert.ok(tags.includes("v" + version), "Expected the release tag v" + version);
console.log("Package, lockfile and release tag agree on v" + version);
