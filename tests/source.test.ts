import assert from "node:assert/strict";
import test from "node:test";
import { readRecentFocusSource, type TimelineFetch } from "../server/source";

type Item = Record<string, unknown>;

function fakeTimeline(items: Item[]): { fetch: TimelineFetch; tailLimits: number[] } {
  const tailLimits: number[] = [];
  const entries = items.map((item) => ({ item }));
  const fetch: TimelineFetch = async ({ direction, limit }) => {
    if (direction === "tail") {
      tailLimits.push(limit);
      return { entries: entries.slice(-limit) };
    }
    return { entries: entries.slice(0, limit) };
  };
  return { fetch, tailLimits };
}

const user = (text: string): Item => ({ type: "user_message", text });
const fromAgent = (text: string): Item => ({ type: "tool_call", agentMessage: { text } });
const toolCalls = (count: number): Item[] =>
  Array.from({ length: count }, (_, i) => ({ type: "tool_call", name: "shell", callId: `c${i}` }));

test("readRecentFocusSource widens the tail past tool-heavy turns and automation pokes", async () => {
  const { fetch, tailLimits } = fakeTimeline([
    fromAgent("检查 Headscale DERP 证书"),
    { type: "assistant_message", text: "收到" },
    user("现在改成给 Vaultwarden 配置每日备份"),
    { type: "assistant_message", text: "收到" },
    user("Resume working."),
    ...toolCalls(70),
    { type: "assistant_message", text: "完成" },
    user("Resume working."),
    ...toolCalls(30),
    user("/compact"),
    { type: "assistant_message", text: "完成" },
  ]);
  const source = await readRecentFocusSource(fetch);
  assert.match(source ?? "", /<original_task>\n检查 Headscale DERP 证书\n/);
  assert.match(source ?? "", /<recent_focus>\n- 现在改成给 Vaultwarden 配置每日备份\n/);
  assert.ok(!(source ?? "").includes("Resume working"));
  assert.deepEqual(tailLimits, [20, 80, 200]);
});

test("readRecentFocusSource stops at the first window with signal", async () => {
  const { fetch, tailLimits } = fakeTimeline([user("修复鉴权"), user("顺便加上单测")]);
  const source = await readRecentFocusSource(fetch);
  assert.match(source ?? "", /- 顺便加上单测/);
  assert.deepEqual(tailLimits, [20]);
});

test("readRecentFocusSource returns null for an empty or noise-only timeline", async () => {
  assert.equal(await readRecentFocusSource(fakeTimeline([]).fetch), null);
  assert.equal(await readRecentFocusSource(fakeTimeline([user("Resume working."), user("/compact")]).fetch), null);
});
