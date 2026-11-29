import { execFile } from "node:child_process";

const CLI_TIMEOUT_MS = 15_000;

interface AgentHandleWithTitle {
  setTitle?: (title: string) => Promise<void>;
}

interface AgentRefSource {
  agents: { ref(agentId: string): unknown };
}

export type RenameAgentCli = (args: string[]) => Promise<void>;

function runPaseoCli(args: string[]): Promise<void> {
  const bin = process.env.PASEO_BIN || "paseo";
  const home = process.env.PASEO_HOME;
  const fullArgs = home ? [...args, "--home", home] : args;
  return new Promise((resolve, reject) => {
    execFile(bin, fullArgs, { timeout: CLI_TIMEOUT_MS }, (error, _stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.trim() || error.message));
        return;
      }
      resolve();
    });
  });
}

/**
 * Renames an agent (its Tab title). Uses `PaseoAgentHandle.setTitle` when the SDK provides it
 * (proposed in getpaseo/paseo discussion #8420); otherwise falls back to
 * `paseo agent update <id> --name <title>` against this plugin's daemon home.
 */
export async function renameAgent(
  paseo: AgentRefSource,
  agentId: string,
  title: string,
  cli: RenameAgentCli = runPaseoCli,
): Promise<"sdk" | "cli"> {
  const handle = paseo.agents.ref(agentId) as AgentHandleWithTitle;
  if (typeof handle.setTitle === "function") {
    await handle.setTitle(title);
    return "sdk";
  }
  await cli(["agent", "update", agentId, "--name", title, "--json"]);
  return "cli";
}

interface TabAgentCandidate {
  id: string;
  archivedAt?: string | null;
  parentAgentId?: string | null;
}

/**
 * The single agent whose Tab should mirror the workspace title, or null when the workspace has
 * no such agent or several (each Tab then keeps its own title).
 */
export function pickSoleTabAgent<T extends TabAgentCandidate>(rankedAgents: readonly T[]): T | null {
  const visible = rankedAgents.filter((agent) => !agent.archivedAt && !agent.parentAgentId);
  return visible.length === 1 ? visible[0]! : null;
}
