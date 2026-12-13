/* Finds this run's agent processes by the tag on their command lines. */
"use strict";
const fs = require("fs");

/** Pids of live processes whose arguments include `tag` (Linux /proc; elsewhere none are seen). */
function agentsTagged(tag) {
  if (!fs.existsSync("/proc")) return [];
  const out = [];
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      if (fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(tag)) out.push(Number(pid));
    } catch {
      /* exited meanwhile */
    }
  }
  return out;
}

module.exports = { agentsTagged };
