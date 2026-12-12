// Preload (`node --require`) for node-launched agents: exit 2 s after stdin
// ends (the ACP shutdown signal) or as soon as the parent process is gone.
"use strict";
const parent = process.ppid;
setInterval(() => {
  try {
    process.kill(parent, 0);
  } catch {
    process.exit(0);
  }
}, 1000).unref();
process.stdin.once("end", () => setTimeout(() => process.exit(0), 2000).unref());
