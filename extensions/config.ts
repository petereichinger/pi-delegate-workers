import { createScopedJsonStore } from "pi-scoped-config";

export const PROFILE_NAMES = ["fast", "balanced", "deep"] as const;
export type ProfileName = (typeof PROFILE_NAMES)[number];

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const TIER_NAMES = [...PROFILE_NAMES, "advisor"] as const;
export type TierName = (typeof TIER_NAMES)[number];

export type DelegateTierSettings = {
  model?: string | null;
  thinkingLevel?: ThinkingLevel | null;
};

export type DelegateTierConfig = {
  id: TierName;
  model: string;
  thinkingLevel?: ThinkingLevel;
};

export type DelegateModelSetConfig = Partial<Record<TierName, DelegateTierSettings | null>>;

export const FEATURE_NAMES = [
  "nesting",
  "advisor",
  "structuredOutput",
  "artifacts",
  "worktree",
  "replicas",
] as const;
export type FeatureName = (typeof FEATURE_NAMES)[number];
export type FeatureFlags = Record<FeatureName, boolean>;

export const DEFAULT_FEATURES: FeatureFlags = {
  nesting: true,
  advisor: true,
  structuredOutput: true,
  artifacts: true,
  worktree: false,
  replicas: false,
};

export const FEATURES_ENV = "PI_DELEGATE_FEATURES";

export type ParentModelRoute = {
  models: string[];
  modelSet: string;
};

export type IsolationConfig = {
  setupCommand: string | null;
  poolDir: string | null;
  initialPoolSize: number;
  maxPoolSize: number;
  idleTimeoutMinutes: number;
  resetRemove: string[];
};

export const DEFAULT_ISOLATION: IsolationConfig = {
  setupCommand: null,
  poolDir: null,
  initialPoolSize: 2,
  maxPoolSize: 8,
  idleTimeoutMinutes: 60,
  resetRemove: [],
};

export type DelegateConfig = {
  version: 2;
  defaultModelSet?: string | null;
  modelSets?: Record<string, DelegateModelSetConfig | null>;
  parentModelRoutes?: ParentModelRoute[] | null;
  features?: Partial<FeatureFlags>;
  isolation?: Partial<IsolationConfig>;
};

export type ResolvedDelegateConfig = {
  version: 2;
  defaultModelSet?: string;
  modelSets: Record<string, DelegateModelSetConfig>;
  parentModelRoutes: ParentModelRoute[];
  features: FeatureFlags;
  isolation: IsolationConfig;
};

export type LoadedDelegateConfig = {
  config: ResolvedDelegateConfig;
  warnings: readonly string[];
  paths: {
    global: string;
    repo?: string;
    directory?: string;
  };
};

const TIER_NAME_SET = new Set<string>(TIER_NAMES);
const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);
const ROOT_FIELDS = new Set([
  "version",
  "defaultModelSet",
  "modelSets",
  "parentModelRoutes",
  "features",
  "isolation",
]);
const TIER_FIELDS = new Set(["model", "thinkingLevel"]);
const ROUTE_FIELDS = new Set(["models", "modelSet"]);
const FEATURE_NAME_SET = new Set<string>(FEATURE_NAMES);
const MODEL_SET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const MODEL_PATTERN = /^[^/\s]+\/[^/\s][^\s]*$/;

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function decodeTierSettings(
  rawTier: unknown,
  label: string,
  warnings: string[],
): DelegateTierSettings {
  const tier = objectValue(rawTier, label);
  for (const field of Object.keys(tier)) {
    if (!TIER_FIELDS.has(field)) {
      warnings.push(`unknown ${label} field ignored: ${field}`);
    }
  }

  if (Object.hasOwn(tier, "advisorOnly")) {
    throw new TypeError(`${label}.advisorOnly is not supported in version 2; use the advisor tier`);
  }

  const decoded: DelegateTierSettings = {};
  if (tier.model !== undefined) {
    if (tier.model === null) {
      decoded.model = null;
    } else if (
      typeof tier.model === "string" &&
      MODEL_PATTERN.test(tier.model)
    ) {
      decoded.model = tier.model;
    } else {
      throw new TypeError(`${label}.model must be null or a provider/model string`);
    }
  }

  if (tier.thinkingLevel !== undefined) {
    if (tier.thinkingLevel === null) {
      decoded.thinkingLevel = null;
    } else if (
      typeof tier.thinkingLevel === "string" &&
      THINKING_LEVEL_SET.has(tier.thinkingLevel)
    ) {
      decoded.thinkingLevel = tier.thinkingLevel as ThinkingLevel;
    } else {
      throw new TypeError(
        `${label}.thinkingLevel must be null or one of: ${THINKING_LEVELS.join(", ")}`,
      );
    }
  }

  return decoded;
}

function decodeModelSetName(value: unknown, label: string): string {
  if (typeof value !== "string" || !MODEL_SET_NAME_PATTERN.test(value)) {
    throw new TypeError(
      `${label} must start with an alphanumeric character and contain only alphanumeric characters, dots, underscores, or hyphens`,
    );
  }
  return value;
}

function decodeModelSet(
  value: unknown,
  label: string,
  warnings: string[],
): DelegateModelSetConfig {
  const modelSet = objectValue(value, label);
  const decoded: DelegateModelSetConfig = {};
  for (const [name, rawTier] of Object.entries(modelSet)) {
    if (!TIER_NAME_SET.has(name)) {
      throw new TypeError(`${label} has an unknown tier: ${name}; use ${TIER_NAMES.join(", ")}`);
    }
    decoded[name as TierName] = rawTier === null ? null : decodeTierSettings(rawTier, `${label}.${name}`, warnings);
  }
  return decoded;
}

export function decodeAdvisorTiers(value: unknown): DelegateTierConfig[] {
  if (!Array.isArray(value)) throw new TypeError("Advisor tiers must be an array");
  return value.map((entry, index) => {
    const label = `Advisor tiers[${index}]`;
    const tier = objectValue(entry, label);
    if (typeof tier.id !== "string" || !TIER_NAME_SET.has(tier.id)) {
      throw new TypeError(`${label}.id must be one of: ${TIER_NAMES.join(", ")}`);
    }
    const { model, thinkingLevel } = decodeTierSettings({ model: tier.model, thinkingLevel: tier.thinkingLevel }, label, []);
    if (!model) throw new TypeError(`${label}.model must be a provider/model string`);
    return { id: tier.id as TierName, model, ...(thinkingLevel == null ? {} : { thinkingLevel }) };
  });
}

function decodeFeature(
  value: unknown,
  label: string,
): boolean {
  if (typeof value !== "boolean") throw new TypeError(`${label} must be a boolean`);
  return value;
}

function decodeFeatures(rawFeatures: unknown, warnings: string[]): Partial<FeatureFlags> {
  const features = objectValue(rawFeatures, "features");
  const decoded: Partial<FeatureFlags> = {};
  for (const [name, value] of Object.entries(features)) {
    if (!FEATURE_NAME_SET.has(name)) {
      warnings.push(`unknown features flag ignored: ${name}`);
      continue;
    }
    decoded[name as FeatureName] = decodeFeature(value, `features.${name}`);
  }
  return decoded;
}

function decodeIsolation(value: unknown, warnings: string[]): Partial<IsolationConfig> {
  const isolation = objectValue(value, "isolation");
  const decoded: Partial<IsolationConfig> = {};
  for (const [field, entry] of Object.entries(isolation)) {
    switch (field) {
      case "setupCommand":
      case "poolDir":
        if (entry !== null && typeof entry !== "string") {
          throw new TypeError(`isolation.${field} must be a string or null`);
        }
        decoded[field] = entry;
        break;
      case "initialPoolSize":
      case "maxPoolSize":
      case "idleTimeoutMinutes": {
        const minimum = field === "initialPoolSize" ? 0 : 1;
        if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry < minimum) {
          throw new TypeError(`isolation.${field} must be an integer of at least ${minimum}`);
        }
        decoded[field] = entry;
        break;
      }
      case "resetRemove":
        if (!Array.isArray(entry) || !entry.every((path) => typeof path === "string")) {
          throw new TypeError("isolation.resetRemove must be an array of strings");
        }
        decoded.resetRemove = [...entry];
        break;
      default:
        warnings.push(`unknown isolation field ignored: ${field}`);
    }
  }
  return decoded;
}

export function decodeDelegateConfig(value: unknown): {
  value: DelegateConfig;
  warnings: string[];
} {
  const root = objectValue(value, "config");
  if (root.version !== 2) {
    throw new TypeError("version must be 2; migrate existing delegate-workers configs manually");
  }
  if (Object.hasOwn(root, "profiles") || Object.hasOwn(root, "defaultProfile")) {
    throw new TypeError("Global profiles and defaultProfile are not supported in version 2; configure tiers directly in modelSets");
  }

  const warnings = Object.keys(root)
    .filter((field) => !ROOT_FIELDS.has(field))
    .map((field) => `unknown root field ignored: ${field}`);
  const config: DelegateConfig = { version: 2 };

  if (root.defaultModelSet !== undefined) {
    config.defaultModelSet = root.defaultModelSet === null
      ? null
      : decodeModelSetName(root.defaultModelSet, "defaultModelSet");
  }

  if (root.modelSets !== undefined) {
    const modelSets = objectValue(root.modelSets, "modelSets");
    config.modelSets = {};
    for (const [name, rawModelSet] of Object.entries(modelSets)) {
      decodeModelSetName(name, `modelSets key ${JSON.stringify(name)}`);
      if (rawModelSet === null) {
        config.modelSets[name] = null;
        continue;
      }

      config.modelSets[name] = decodeModelSet(
        rawModelSet,
        `modelSets.${name}`,
        warnings,
      );
    }
  }

  if (root.parentModelRoutes !== undefined) {
    if (root.parentModelRoutes === null) {
      config.parentModelRoutes = null;
    } else {
      if (!Array.isArray(root.parentModelRoutes)) {
        throw new TypeError("parentModelRoutes must be null or an array");
      }
      config.parentModelRoutes = root.parentModelRoutes.map((rawRoute, index) => {
        const label = `parentModelRoutes[${index}]`;
        const route = objectValue(rawRoute, label);
        for (const field of Object.keys(route)) {
          if (!ROUTE_FIELDS.has(field)) {
            warnings.push(`unknown ${label} field ignored: ${field}`);
          }
        }
        if (!Array.isArray(route.models) || route.models.length === 0) {
          throw new TypeError(`${label}.models must be a non-empty array`);
        }
        const models = route.models.map((pattern, patternIndex) => {
          if (typeof pattern !== "string" || !MODEL_PATTERN.test(pattern)) {
            throw new TypeError(
              `${label}.models[${patternIndex}] must be a provider/model pattern`,
            );
          }
          return pattern;
        });
        return {
          models,
          modelSet: decodeModelSetName(route.modelSet, `${label}.modelSet`),
        };
      });
    }
  }

  if (root.features !== undefined) {
    config.features = decodeFeatures(root.features, warnings);
  }

  if (root.isolation !== undefined) {
    config.isolation = decodeIsolation(root.isolation, warnings);
  }

  return { value: config, warnings };
}

export function mergeDelegateConfigs(
  configs: Array<DelegateConfig | undefined>,
): ResolvedDelegateConfig {
  const merged: ResolvedDelegateConfig = {
    version: 2,
    modelSets: {},
    parentModelRoutes: [],
    features: { ...DEFAULT_FEATURES },
    isolation: { ...DEFAULT_ISOLATION, resetRemove: [] },
  };

  for (const config of configs) {
    if (!config) continue;
    Object.assign(merged.features, config.features);
    if (config.isolation) {
      Object.assign(merged.isolation, config.isolation);
      if (config.isolation.resetRemove) merged.isolation.resetRemove = [...config.isolation.resetRemove];
    }

    if (Object.hasOwn(config, "defaultModelSet")) {
      if (config.defaultModelSet === null) delete merged.defaultModelSet;
      else merged.defaultModelSet = config.defaultModelSet;
    }

    for (const [name, modelSet] of Object.entries(config.modelSets ?? {})) {
      if (modelSet === null) {
        delete merged.modelSets[name];
        continue;
      }
      let target = Object.hasOwn(merged.modelSets, name)
        ? merged.modelSets[name]
        : undefined;
      if (!target) {
        target = {};
        merged.modelSets[name] = target;
      }
      for (const name of TIER_NAMES) {
        const tier = modelSet[name];
        if (tier === null) delete target[name];
        else if (tier !== undefined) target[name] = { ...target[name], ...tier };
      }
    }

    if (Object.hasOwn(config, "parentModelRoutes")) {
      merged.parentModelRoutes = config.parentModelRoutes ?? [];
    }
  }

  if (merged.isolation.initialPoolSize > merged.isolation.maxPoolSize) {
    throw new TypeError("isolation.initialPoolSize must not exceed isolation.maxPoolSize");
  }

  if (
    merged.defaultModelSet !== undefined &&
    !Object.hasOwn(merged.modelSets, merged.defaultModelSet)
  ) {
    throw new TypeError(
      `defaultModelSet references unknown model set: ${merged.defaultModelSet}`,
    );
  }
  for (const [index, route] of merged.parentModelRoutes.entries()) {
    if (!Object.hasOwn(merged.modelSets, route.modelSet)) {
      throw new TypeError(
        `parentModelRoutes[${index}] references unknown model set: ${route.modelSet}`,
      );
    }
  }

  for (const [name, set] of Object.entries(merged.modelSets)) {
    if (set.advisor && !set.advisor.model) {
      throw new TypeError(`modelSets.${name}.advisor.model must be a provider/model string`);
    }
  }

  return merged;
}

export function createDelegateConfigLoader(options: {
  agentDir?: string | (() => string);
  configDirName?: string;
} = {}) {
  const store = createScopedJsonStore<DelegateConfig>({
    name: "delegate-workers",
    decode: decodeDelegateConfig,
    ...options,
  });

  return {
    invalidate: () => store.invalidate(),
    async load(ctx: {
      cwd: string;
      isProjectTrusted?: () => boolean;
    }): Promise<LoadedDelegateConfig> {
      const scoped = await store.load({
        cwd: ctx.cwd,
        projectTrusted:
          typeof ctx.isProjectTrusted === "function" &&
          ctx.isProjectTrusted(),
      });
      if (scoped.errors.length > 0) {
        throw new Error(`delegate-workers config errors:\n${scoped.errors.join("\n")}`);
      }

      return {
        config: mergeDelegateConfigs([
          scoped.global.value as DelegateConfig | undefined,
          scoped.repo?.value as DelegateConfig | undefined,
          scoped.directory?.value as DelegateConfig | undefined,
        ]),
        warnings: scoped.warnings,
        paths: {
          global: scoped.global.sourcePath ?? scoped.global.writePath,
          ...(scoped.repo
            ? { repo: scoped.repo.sourcePath ?? scoped.repo.writePath }
            : {}),
          ...(scoped.directory
            ? {
                directory:
                  scoped.directory.sourcePath ?? scoped.directory.writePath,
              }
            : {}),
        },
      };
    },
  };
}

export const delegateConfigLoader = createDelegateConfigLoader();

export function parseFeatureFlags(value: string | undefined): FeatureFlags {
  if (value === undefined) return { ...DEFAULT_FEATURES };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`${FEATURES_ENV} must be a JSON object of feature booleans`, { cause: error });
  }
  return { ...DEFAULT_FEATURES, ...decodeFeatures(parsed, []) };
}
