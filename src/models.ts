import type { ModelRef, Privacy, RoleName, SwarmConfig } from "./types.ts";

export type Retention = "none" | "logs" | "train" | "30-day";

export interface ModelMeta {
  providerID: string;
  id: string;
  name: string;
  family: string;
  retention: Retention;
  free: boolean;
  notes?: string;
}

/**
 * Conservative catalog of OpenCode free models observed through the V2 catalog
 * (`GET /api/model`). Only models documented as zero-retention are marked
 * `retention: "none"`. Everything else is denied in `zero-retention` privacy mode.
 * The catalog is intentionally static so privacy decisions do not depend on the
 * network or on model metadata served at runtime.
 */
export const FREE_MODELS: ModelMeta[] = [
  {
    providerID: "opencode",
    id: "deepseek-v4.1-flash-free",
    name: "DeepSeek V4.1 Flash 1214 Free",
    family: "deepseek",
    retention: "none",
    free: true,
    notes: "zero-retention provider policy",
  },
  {
    providerID: "opencode",
    id: "hy4-flash-free",
    name: "Hy4.1 flash Free",
    family: "hy",
    retention: "none",
    free: true,
    notes: "zero-retention provider policy",
  },
  {
    providerID: "opencode",
    id: "mimo-v2.6-flash-free",
    name: "MiMo-V2.6-Flash Free",
    family: "mimo",
    retention: "logs",
    free: true,
  },
  {
    providerID: "opencode",
    id: "nemotron-3.5-lightning-free",
    name: "Nemotron 3.5 Lightning Free",
    family: "nemotron",
    retention: "train",
    free: true,
  },
  {
    providerID: "opencode",
    id: "nemotron-3.5-super-vl-free",
    name: "Nemotron 3.5 Super VL Free",
    family: "nemotron",
    retention: "train",
    free: true,
  },
  {
    providerID: "opencode",
    id: "big-pickle",
    name: "Big Pickle",
    family: "pickle",
    retention: "train",
    free: true,
    notes: "not zero-retention; never use for private code",
  },
  {
    providerID: "opencode",
    id: "muse-ember-1.1-free",
    name: "Muse Ember 1.1 Free",
    family: "muse",
    retention: "30-day",
    free: true,
    notes: "region-limited; 30-day retention",
  },
  {
    providerID: "opencode",
    id: "flint-v1.1-free",
    name: "Flint 1.1 Free",
    family: "flint",
    retention: "train",
    free: true,
  },
  {
    providerID: "opencode",
    id: "iceman-free",
    name: "Iceman Free",
    family: "iceman",
    retention: "train",
    free: true,
  },
];

const MODEL_MAP = new Map<string, ModelMeta>(FREE_MODELS.map((m) => [`${m.providerID}/${m.id}`, m]));

export function parseModelRef(input: string): ModelRef {
  const trimmed = input.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new Error(`Invalid model reference "${input}" (expected "providerID/modelID")`);
  }
  let rest = trimmed.slice(slash + 1);
  let variant: string | undefined;
  const hash = rest.indexOf("#");
  if (hash >= 0) {
    variant = rest.slice(hash + 1);
    rest = rest.slice(0, hash);
  }
  const ref: ModelRef = { providerID: trimmed.slice(0, slash), id: rest };
  if (variant) ref.variant = variant;
  return ref;
}

export function modelRefToString(ref: ModelRef): string {
  return `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`;
}

export function findModelMeta(ref: ModelRef): ModelMeta | undefined {
  return MODEL_MAP.get(`${ref.providerID}/${ref.id}`);
}

export function modelFamily(ref: ModelRef): string {
  return findModelMeta(ref)?.family ?? ref.id;
}

export function isAllowedForPrivacy(ref: ModelRef, privacy: Privacy): boolean {
  const meta = findModelMeta(ref);
  if (privacy === "open") return true;
  return meta !== undefined && meta.free && meta.retention === "none";
}

export interface PrivacyCheckResult {
  config: SwarmConfig;
  warnings: string[];
  errors: string[];
}

/**
 * Filter every role's model list according to the privacy policy. Disallowed
 * models are removed (never silently downgraded): if a role ends up empty the
 * run is rejected with an explicit error.
 */
export function applyPrivacyPolicy(config: SwarmConfig): PrivacyCheckResult {
  const warnings: string[] = [];
  const errors: string[] = [];
  const models = {} as Record<RoleName, string[]>;
  const roles: RoleName[] = ["planner", "coder", "tester", "reviewer", "resolver"];

  for (const role of roles) {
    const configured = config.models[role] ?? [];
    const allowed: string[] = [];
    for (const raw of configured) {
      let ref: ModelRef;
      try {
        ref = parseModelRef(raw);
      } catch (err) {
        errors.push(`models.${role}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (isAllowedForPrivacy(ref, config.privacy)) {
        if (!allowed.includes(raw)) allowed.push(raw);
      } else {
        const meta = findModelMeta(ref);
        const retention = meta ? meta.retention : "unknown";
        warnings.push(
          `models.${role}: dropped "${raw}" (retention=${retention}) because privacy="${config.privacy}"`,
        );
      }
    }
    if (allowed.length === 0) {
      errors.push(`models.${role}: no models are allowed under privacy="${config.privacy}"`);
    }
    models[role] = allowed;
  }

  return { config: { ...config, models }, warnings, errors };
}

export interface PickOptions {
  /** 1-based attempt number. Retries rotate to the next configured model. */
  attempt?: number;
  /** Prefer a model from a different family (used for independent review). */
  avoidFamily?: string;
}

export class ModelRouter {
  constructor(private readonly config: SwarmConfig) {}

  allowed(role: RoleName): string[] {
    return (this.config.models[role] ?? []).filter((m) => isAllowedForPrivacy(parseModelRef(m), this.config.privacy));
  }

  pick(role: RoleName, opts: PickOptions = {}): ModelRef {
    const list = this.allowed(role);
    if (list.length === 0) {
      throw new Error(`No allowed models configured for role "${role}" under privacy="${this.config.privacy}"`);
    }
    const attempt = Math.max(1, opts.attempt ?? 1);
    const start = (attempt - 1) % list.length;
    if (opts.avoidFamily) {
      for (let i = 0; i < list.length; i++) {
        const raw = list[(start + i) % list.length]!;
        if (modelFamily(parseModelRef(raw)) !== opts.avoidFamily) return parseModelRef(raw);
      }
    }
    return parseModelRef(list[start]!);
  }
}
