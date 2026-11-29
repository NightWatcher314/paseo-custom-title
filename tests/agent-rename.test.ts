import assert from "node:assert/strict";
import test from "node:test";
import { pickSoleTabAgent, renameAgent } from "../server/agent-rename";

test("renameAgent uses the SDK handle when it has setTitle", async () => {
  const calls: string[] = [];
  const paseo = {
    agents: { ref: (id: string) => ({ setTitle: async (title: string) => void calls.push(`${id}:${title}`) }) },
  };
  const via = await renameAgent(paseo, "a1", "Headscale：证书检查", async () => {
    throw new Error("CLI must not run");
  });
  assert.equal(via, "sdk");
  assert.deepEqual(calls, ["a1:Headscale：证书检查"]);
});

test("renameAgent falls back to the CLI on an SDK without setTitle", async () => {
  const cliArgs: string[][] = [];
  const paseo = { agents: { ref: () => ({}) } };
  const via = await renameAgent(paseo, "a1", "Outline：升级", async (args) => {
    cliArgs.push(args);
  });
  assert.equal(via, "cli");
  assert.deepEqual(cliArgs, [["agent", "update", "a1", "--name", "Outline：升级", "--json"]]);
});

test("pickSoleTabAgent returns the only active root agent", () => {
  assert.equal(pickSoleTabAgent([{ id: "a" }])?.id, "a");
  assert.equal(
    pickSoleTabAgent([
      { id: "a" },
      { id: "old", archivedAt: "2026-11-01T00:00:00Z" },
      { id: "sub", parentAgentId: "a" },
    ])?.id,
    "a",
  );
});

test("pickSoleTabAgent leaves Tabs alone with several or no agents", () => {
  assert.equal(pickSoleTabAgent([{ id: "a" }, { id: "b" }]), null);
  assert.equal(pickSoleTabAgent([]), null);
});
