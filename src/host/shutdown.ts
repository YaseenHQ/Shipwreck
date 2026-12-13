/** Deactivation timing. */

/** How long deactivation waits before letting VS Code end the extension host. */
export const SHUTDOWN_DEADLINE_MS = 1500;

/**
 * How long an agent gets to exit on its own at deactivation before its
 * process group is killed. It ends well inside the deadline: once the host
 * is gone nothing kills the group, and the agent's own child processes
 * would outlive the window.
 */
export const SHUTDOWN_AGENT_GRACE_MS = 800;
