import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createDelegateConfigLoader,
  decodeDelegateConfig,
  DEFAULT_FEATURES,
  mergeDelegateConfigs,
  parseFeatureFlags,
} from "../extensions/config.ts";

test("isolation settings validate and merge across scopes", () => {
  assert.deepEqual(mergeDelegateConfigs([]).isolation, {
    setupCommand: null, poolDir: null, initialPoolSize: 2, maxPoolSize: 8,
    idleTimeoutMinutes: 60, resetRemove: [],
  });
  const global = decodeDelegateConfig({ version: 2, isolation: {
    setupCommand: "npm ci", poolDir: "/tmp/pool", initialPoolSize: 4,
    maxPoolSize: 6, resetRemove: ["dist"],
  } }).value;
  const repo = decodeDelegateConfig({ version: 2, isolation: {
    setupCommand: null, initialPoolSize: 0, resetRemove: ["cache"],
  } }).value;
  assert.deepEqual(mergeDelegateConfigs([global, repo]).isolation, {
    setupCommand: null, poolDir: "/tmp/pool", initialPoolSize: 0, maxPoolSize: 6,
    idleTimeoutMinutes: 60, resetRemove: ["cache"],
  });
  assert.doesNotThrow(() => mergeDelegateConfigs([decodeDelegateConfig({ version: 2, isolation: { initialPoolSize: 1, maxPoolSize: 1 } }).value]));
  assert.throws(() => mergeDelegateConfigs([global, decodeDelegateConfig({ version: 2, isolation: { maxPoolSize: 3 } }).value]), /initialPoolSize.*maxPoolSize/);
  assert.deepEqual(decodeDelegateConfig({ version: 2, isolation: { future: true } }).warnings, ["unknown isolation field ignored: future"]);
  for (const isolation of [null, [], { setupCommand: 1 }, { poolDir: false }, { initialPoolSize: -1 }, { initialPoolSize: 0.5 }, { maxPoolSize: 0 }, { idleTimeoutMinutes: 0 }, { resetRemove: [1] }]) {
    assert.throws(() => decodeDelegateConfig({ version: 2, isolation }), /isolation/);
  }
});

test("requires version 2 and rejects v1 layouts rather than migrating them", () => {
  for (const version of [undefined, 1, 3, "2"]) {
    assert.throws(() => decodeDelegateConfig({ version }), /version must be 2.*migrate.*manually/);
  }
  for (const field of ["profiles", "defaultProfile"]) {
    assert.throws(() => decodeDelegateConfig({ version: 2, [field]: {} }), /not supported in version 2/);
  }
  for (const tier of ["profiles", "tiers", "quick"]) {
    assert.throws(() => decodeDelegateConfig({
      version: 2, modelSets: { team: { [tier]: {} } },
    }), /unknown tier/);
  }
  assert.throws(() => decodeDelegateConfig({
    version: 2, modelSets: { team: { advisor: { model: "test/advisor", advisorOnly: true } } },
  }), /advisorOnly is not supported/);
});

test("merges tiers by field, replaces routes, and supports inherited clears", () => {
  const global = decodeDelegateConfig({
    version: 2,
    defaultModelSet: "claude",
    modelSets: {
      claude: {
        fast: { model: "test/fast", thinkingLevel: "low" },
        balanced: { model: "test/balanced" },
        deep: { model: "test/deep", thinkingLevel: "high" },
        advisor: { model: "test/advisor" },
      },
      diverse: { deep: { model: "test/other" } },
    },
    parentModelRoutes: [{ models: ["anthropic/claude-*"], modelSet: "claude" }],
  }).value;
  const repo = decodeDelegateConfig({
    version: 2,
    modelSets: {
      claude: {
        fast: { model: null },
        balanced: null,
        deep: { thinkingLevel: "max" },
        advisor: { thinkingLevel: "xhigh" },
      },
    },
    parentModelRoutes: [{ models: ["openrouter/claude-*"], modelSet: "claude" }],
  }).value;

  const merged = mergeDelegateConfigs([global, repo]);
  assert.equal(merged.defaultModelSet, "claude");
  assert.deepEqual(merged.modelSets.claude, {
    fast: { model: null, thinkingLevel: "low" },
    deep: { model: "test/deep", thinkingLevel: "max" },
    advisor: { model: "test/advisor", thinkingLevel: "xhigh" },
  });
  assert.equal(global.modelSets?.claude?.deep?.thinkingLevel, "high");
  assert.deepEqual(merged.parentModelRoutes, [
    { models: ["openrouter/claude-*"], modelSet: "claude" },
  ]);

  const cleared = mergeDelegateConfigs([global, repo, decodeDelegateConfig({
    version: 2,
    defaultModelSet: null,
    modelSets: { claude: { advisor: null }, diverse: null },
    parentModelRoutes: null,
  }).value]);
  assert.equal(cleared.defaultModelSet, undefined);
  assert.equal(cleared.modelSets.diverse, undefined);
  assert.equal(cleared.modelSets.claude?.advisor, undefined);
  assert.deepEqual(cleared.parentModelRoutes, []);
});

test("supports model-set names that overlap Object prototype properties", () => {
  const { value } = decodeDelegateConfig({
    version: 2,
    defaultModelSet: "constructor",
    modelSets: { constructor: { fast: { model: "test/small" } } },
  });
  const merged = mergeDelegateConfigs([value]);
  assert.equal(merged.defaultModelSet, "constructor");
  assert.deepEqual(merged.modelSets.constructor, { fast: { model: "test/small" } });
});

test("validates advisor models and model-set references after merging", () => {
  assert.throws(
    () => mergeDelegateConfigs([{ version: 2, defaultModelSet: "missing" }]),
    /defaultModelSet references unknown model set: missing/,
  );
  assert.throws(
    () => mergeDelegateConfigs([{ version: 2, parentModelRoutes: [{ models: ["anthropic/*"], modelSet: "missing" }] }]),
    /parentModelRoutes\[0\] references unknown model set: missing/,
  );
  assert.throws(
    () => mergeDelegateConfigs([{ version: 2, modelSets: { team: { advisor: { thinkingLevel: "high" } } } }]),
    /modelSets\.team\.advisor\.model/,
  );
});

test("rejects malformed tiers and warns about unknown tier fields", () => {
  const decodeFast = (fast: unknown) => decodeDelegateConfig({ version: 2, modelSets: { team: { fast } } });
  for (const model of ["bare-id", "provider//model", "provider/model with-space", "provider/model\nextra"]) {
    assert.throws(() => decodeFast({ model }), /provider\/model/);
  }
  assert.throws(() => decodeFast({ thinkingLevel: "extreme" }), /thinkingLevel/);
  assert.throws(() => decodeFast("small"), /must be an object/);
  assert.deepEqual(decodeFast({ extra: true }).warnings, ["unknown modelSets.team.fast field ignored: extra"]);
  assert.throws(() => decodeDelegateConfig({ version: 2, modelSets: { "bad name": {} } }), /modelSets key/);
  assert.throws(() => decodeDelegateConfig({
    version: 2, parentModelRoutes: [{ models: ["bare-model"], modelSet: "team" }],
  }), /provider\/model pattern/);
});

test("untrusted config loading ignores malformed Git metadata", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-delegate-untrusted-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, ".git"), "malformed git metadata", "utf8");

  const loader = createDelegateConfigLoader({ agentDir, configDirName: ".pi" });
  const loaded = await loader.load({
    cwd,
    isProjectTrusted: () => false,
  });
  assert.deepEqual(loaded.config.modelSets, {});
  assert.equal(loaded.paths.repo, undefined);
  assert.equal(loaded.paths.directory, undefined);
});

test("loads global, repository, and directory config in precedence order", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-delegate-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const repository = join(root, "project");
  const cwd = join(repository, "service");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(join(repository, ".git"), { recursive: true });
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await writeFile(
    join(agentDir, "extensions", "delegate-workers.json"),
    JSON.stringify({ version: 2, defaultModelSet: "team", modelSets: {
      team: { fast: { model: "openai/small", thinkingLevel: "low" } },
    } }),
  );
  await writeFile(
    join(repository, ".git", "pi-delegate-workers.json"),
    JSON.stringify({ version: 2, modelSets: { team: { fast: { thinkingLevel: "medium" } } } }),
  );
  const directoryPath = join(cwd, ".pi", "delegate-workers.json");
  await writeFile(directoryPath, JSON.stringify({
    version: 2, modelSets: { team: { fast: { model: "openai/local" } } },
  }));

  const loader = createDelegateConfigLoader({ agentDir, configDirName: ".pi" });
  const loaded = await loader.load({ cwd, isProjectTrusted: () => true });
  assert.equal(loaded.config.defaultModelSet, "team");
  assert.deepEqual(loaded.config.modelSets.team?.fast, {
    model: "openai/local",
    thinkingLevel: "medium",
  });

  await writeFile(directoryPath, JSON.stringify({ version: 1 }));
  loader.invalidate();
  await assert.rejects(loader.load({ cwd, isProjectTrusted: () => true }), /version must be 2/);
  const untrusted = await loader.load({ cwd, isProjectTrusted: () => false });
  assert.deepEqual(untrusted.config.modelSets.team?.fast, {
    model: "openai/small",
    thinkingLevel: "low",
  });
});

test("features use their defaults and merge per flag across scopes", () => {
  assert.deepEqual(mergeDelegateConfigs([]).features, DEFAULT_FEATURES);
  const global = decodeDelegateConfig({ version: 2, features: { worktree: true, nesting: false } }).value;
  const directory = decodeDelegateConfig({ version: 2, features: { nesting: true } }).value;
  assert.deepEqual(mergeDelegateConfigs([global]).features, { ...DEFAULT_FEATURES, worktree: true, nesting: false });
  assert.deepEqual(mergeDelegateConfigs([global, directory]).features, { ...DEFAULT_FEATURES, worktree: true });
});

test("features reject non-boolean flags and warn about unknown flags", () => {
  assert.throws(() => decodeDelegateConfig({ version: 2, features: [] }), /features must be an object/);
  assert.throws(() => decodeDelegateConfig({ version: 2, features: { replicas: "yes" } }), /features\.replicas must be a boolean/);
  const { value, warnings } = decodeDelegateConfig({ version: 2, features: { artifact: true } });
  assert.deepEqual(value.features, {});
  assert.deepEqual(warnings, ["unknown features flag ignored: artifact"]);
});

test("the inherited feature environment variable must be a JSON object", () => {
  assert.deepEqual(parseFeatureFlags(undefined), DEFAULT_FEATURES);
  assert.deepEqual(parseFeatureFlags(JSON.stringify({ nesting: false })), { ...DEFAULT_FEATURES, nesting: false });
  assert.deepEqual(parseFeatureFlags('{"unknown":true}'), DEFAULT_FEATURES);
  assert.throws(() => parseFeatureFlags("nesting"), /PI_DELEGATE_FEATURES must be a JSON object/);
  assert.throws(() => parseFeatureFlags('{"advisor":"yes"}'), /features\.advisor must be a boolean/);
});
