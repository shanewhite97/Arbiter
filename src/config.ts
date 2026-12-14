import { readFileSync, existsSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

export const MODES = ["enforce", "advise", "record", "off"] as const;
export type Mode = (typeof MODES)[number];

export const STAKES = ["low", "medium", "high", "critical"] as const;
export type Stakes = (typeof STAKES)[number];

const lambda = z.union([z.number().positive(), z.literal("never")]);

const areaSchema = z.object({
  name: z.string().min(1),
  owner: z.string().min(1),
  mode: z.enum(MODES).default("advise"),
  stakes: z.enum(STAKES).default("medium"),
  paths: z.array(z.string()).default([]),
  description: z.string().optional(),
});
export type Area = z.infer<typeof areaSchema>;

const configSchema = z.object({
  service: z
    .object({
      port: z.number().int().default(7300),
      host: z.string().default("127.0.0.1"),
      database_url: z.string().optional(),
      key_file: z.string().default(".arbiter/receipt-key.pem"),
    })
    .prefault({}),
  embedder: z.enum(["minilm", "hash"]).default("minilm"),
  // How many times worse a wrong answer is than asking a person, per stakes
  // level. The service answers only when confidence > λ / (1 + λ).
  stakes: z
    .object({
      low: lambda.default(1),
      medium: lambda.default(4),
      high: lambda.default(20),
      critical: lambda.default("never"),
    })
    .prefault({}),
  retrieval: z
    .object({
      // Cosine similarity below which a past ruling is not evidence at all.
      near: z.number().min(0).max(1).default(0.7),
      // Similarity at which an approved rule counts as covering the question.
      rule_match: z.number().min(0).max(1).default(0.85),
      limit: z.number().int().positive().default(8),
    })
    .prefault({}),
  enforcement: z
    .object({
      // How long an ask counts as "the agent asked" when the Claude Code hook
      // decides whether to let an edit through.
      window_minutes: z.number().int().positive().default(120),
    })
    .prefault({}),
  default_area: areaSchema.prefault({ name: "general", owner: "human:owner" }),
  areas: z.array(areaSchema).default([]),
});
export type Config = z.infer<typeof configSchema>;

export function parseConfig(raw: unknown): Config {
  return configSchema.parse(raw ?? {});
}

export function loadConfig(path = process.env.ARBITER_CONFIG ?? "arbiter.config.yaml"): Config {
  const raw = existsSync(path) ? parse(readFileSync(path, "utf8")) : {};
  const config = parseConfig(raw);
  if (process.env.DATABASE_URL) config.service.database_url = process.env.DATABASE_URL;
  if (process.env.ARBITER_PORT) config.service.port = Number(process.env.ARBITER_PORT);
  if (process.env.ARBITER_HOST) config.service.host = process.env.ARBITER_HOST;
  if (process.env.ARBITER_KEY_FILE) config.service.key_file = process.env.ARBITER_KEY_FILE;
  if (process.env.ARBITER_EMBEDDER === "hash" || process.env.ARBITER_EMBEDDER === "minilm") {
    config.embedder = process.env.ARBITER_EMBEDDER;
  }
  return config;
}

/** Confidence needed to answer without a person, or null when the stakes level always asks. */
export function thresholdFor(config: Config, stakes: Stakes): number | null {
  const l = config.stakes[stakes];
  if (l === "never") return null;
  return l / (1 + l);
}

/** Converts a glob with `*` and `**` to a regular expression. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/**
 * Picks the area for a question: an explicit area name wins, then the first
 * area whose paths match any of the given file paths, then the default area.
 */
export function resolveArea(config: Config, name?: string, paths: string[] = []): Area {
  if (name) {
    const found = config.areas.find((a) => a.name === name);
    if (found) return found;
    if (config.default_area.name === name) return config.default_area;
    throw new Error(`Unknown area "${name}". Known areas: ${areaNames(config).join(", ")}`);
  }
  for (const area of config.areas) {
    const res = area.paths.map(globToRegExp);
    if (paths.some((p) => res.some((r) => r.test(p.replace(/^\.\//, ""))))) return area;
  }
  return config.default_area;
}

export function areaNames(config: Config): string[] {
  return [...config.areas.map((a) => a.name), config.default_area.name];
}
