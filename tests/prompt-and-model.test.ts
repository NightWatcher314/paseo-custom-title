import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveMetadataCandidatesFromData } from "../server/model-resolver";
import {
  buildSourceText,
  buildTitlePrompt,
  deriveProvisionalTitle,
  hasRepoTitleInstructions,
  parseGeneratedTitle,
  ZERO_WIDTH_GUARD,
} from "../server/prompt";

test("deriveProvisionalTitle takes first non-empty line and clamps to 60 chars", () => {
  assert.equal(deriveProvisionalTitle("\n  \n  修复   登录鉴权 bug \n第二行"), "修复 登录鉴权 bug");
  const long = "a".repeat(80);
  assert.equal(deriveProvisionalTitle(long)?.length, 60);
  assert.equal(deriveProvisionalTitle("   \n\t "), null);
});

test("buildSourceText combines prompt and attachment names", () => {
  const combined = buildSourceText({
    prompt: "检查部署日志",
    attachmentNames: ["daemon.log", "config.json"],
  });
  assert.ok(combined?.includes("检查部署日志"));
  assert.ok(combined?.includes("daemon.log, config.json"));
});

test("parseGeneratedTitle handles strict JSON, fenced JSON, think blocks, and plain text", () => {
  assert.equal(parseGeneratedTitle('{"title":"修复 Paseo 标题插件"}', 24), "修复 Paseo 标题插件");
  assert.equal(
    parseGeneratedTitle('<think>思考中</think>\n```json\n{"title": "「排查 PR #42 构建失败」"}\n```', 24),
    "排查 PR #42 构建失败",
  );
  assert.equal(parseGeneratedTitle("优化日志归档脚本", 24), "优化日志归档脚本");
  assert.equal(parseGeneratedTitle('{"title":"这是一个非常非常长的测试标题用于验证截断长度限制"}', 12), "这是一个非常非常长的测试");
  assert.equal(parseGeneratedTitle(`{"title":"含零宽${ZERO_WIDTH_GUARD}空格"}`, 24), "含零宽空格");
});

test("buildTitlePrompt embeds custom instructions, hard cap, and optional hint", () => {
  const prompt = buildTitlePrompt({
    instructions: "使用简洁中文动宾短语",
    maxLength: 18,
    sourceText: "请帮我检查服务器上的 nginx 证书续期问题",
    hint: "突出证书续期",
  });
  assert.ok(prompt.includes("使用简洁中文动宾短语"));
  assert.ok(prompt.includes("at most 18 characters"));
  assert.ok(prompt.includes("突出证书续期"));
  assert.ok(prompt.includes("服务器上的 nginx 证书续期问题"));
});

test("resolveMetadataCandidatesFromData honors manual mode strictly", () => {
  const resolved = resolveMetadataCandidatesFromData({
    configuredProviders: [{ provider: "pi", model: "newapi/deepseek-v4.1-flash" }],
    providerEntries: [
      {
        provider: "claude",
        enabled: true,
        models: [{ id: "claude-haiku-4-5", isDefault: false }],
      },
      {
        provider: "pi",
        enabled: true,
        models: [{ id: "newapi/deepseek-v4.1-flash", isDefault: true }],
      },
    ],
  });
  assert.equal(resolved.mode, "manual");
  assert.deepEqual(resolved.candidates, [
    { provider: "pi", model: "newapi/deepseek-v4.1-flash" },
  ]);
});

test("resolveMetadataCandidatesFromData matches built-in fast models in automatic mode", () => {
  const resolved = resolveMetadataCandidatesFromData({
    configuredProviders: [],
    providerEntries: [
      {
        provider: "codex",
        enabled: true,
        models: [
          {
            id: "gpt-5.4-mini",
            thinkingOptions: [{ id: "low" }, { id: "medium" }],
          },
        ],
      },
      {
        provider: "claude",
        enabled: true,
        models: [{ id: "claude-haiku-4-5" }],
      },
    ],
  });
  assert.equal(resolved.mode, "automatic");
  assert.deepEqual(resolved.candidates, [
    { provider: "claude", model: "claude-haiku-4-5" },
    { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: "low" },
  ]);
});

test("hasRepoTitleInstructions detects repo paseo.json and returns false for non-git dir", async () => {
  const base = await mkdtemp(join(tmpdir(), "paseo-custom-title-test-"));
  try {
    const nonGit = join(base, "non-git");
    await mkdir(nonGit);
    await writeFile(
      join(nonGit, "paseo.json"),
      JSON.stringify({ metadataGeneration: { title: { instructions: "中文标题" } } }),
    );
    assert.equal(await hasRepoTitleInstructions(nonGit), false);

    const gitRepo = join(base, "git-repo");
    const subDir = join(gitRepo, "packages", "app");
    await mkdir(join(gitRepo, ".git"), { recursive: true });
    await mkdir(subDir, { recursive: true });
    await writeFile(
      join(gitRepo, "paseo.json"),
      JSON.stringify({ metadataGeneration: { title: { instructions: "英文标题" } } }),
    );
    assert.equal(await hasRepoTitleInstructions(subDir), true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
