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
      // A person's ruling (or a kept answer) this close answers on its own,
      // like an approved rule, when no close ruling disagrees.
      ruling_match: z.number().min(0).max(1).default(0.85),
      // Below the bar, the closest rulings down to this similarity go to the
      // review model, which says whether one settles the question (needs review.model).
      shortlist: z.number().min(0).max(1).default(0.4),
      model_match: z.boolean().default(true),
      // Models for the model check, cheapest first. Each is asked only when the
      // ones before it found no ruling. Empty: review.model's model alone.
      // Benchmark (201 asks): Sonnet then Opus answered 95% with none wrong, at
      // about $4.40 per 1,000 asks; Opus alone 92%; Haiku alone 90% with 2% wrong.
      match_models: z.array(z.string()).default(["claude-sonnet-5-5", "claude-opus-5-5"]),
      // High stakes need more confidence than one model's match gives (0.9).
      // When on, every model in match_models is asked, and if all name the same
      // ruling it counts as 0.97, enough for high stakes (0.95). Off by default:
      // whether a model may answer high-stakes questions is the owner's call.
      agreement_match: z.boolean().default(false),
    })
    .prefault({}),
  enforcement: z
    .object({
      // How long an ask counts as "the agent asked" when the Claude Code hook
      // decides whether to let an edit through.
      window_minutes: z.number().int().positive().default(120),
    })
    .prefault({}),
  // Arbiter reviews PRs as a GitHub App (ADR 0002). Off until app_id is set.
  review: z
    .object({
      app_id: z.number().int().positive().optional(),
      private_key_file: z.string().default(".arbiter/github-app.pem"),
      check_name: z.string().default("Arbiter"),
      poll_seconds: z.number().int().min(10).default(60),
      posture_minutes: z.number().int().min(1).default(10),
      // Paths that match no area are judged as Enforce, so new folders don't escape.
      unmatched: z.enum(MODES).default("enforce"),
      repos: z.array(z.object({ name: z.string().regex(/^[^/\s]+\/[^/\s]+$/), branch: z.string().default("main") })).default([]),
      // GitHub accounts of people. Every other account is held to agent rules.
      people: z.record(z.string(), z.string().regex(/^human:.+/)).default({}),
      // Lines that agents add to commit messages by default. A person's PR with
      // one of these follows agent rules. Removing a marker only loses this
      // extra check, so it can make the gate stricter, never weaker.
      agent_markers: z.array(z.string()).default([
        "^Co-Authored-By:.*(Claude|Copilot|Gemini|Codex|Cursor|Devin|Antigravity)",
        "noreply@anthropic\\.com",
        "Generated with \\[?Claude Code",
      ]),
      // The review agent (ADR 0002): a model reads each PR's diff, lists the
      // decisions it makes and checks them against asks and rulings. It can
      // only make the check stricter. Needs an Anthropic API key, from
      // ANTHROPIC_API_KEY or the file in key_file.
      model: z
        .object({
          enabled: z.boolean().default(false),
          model: z.string().default("claude-opus-5-5"),
          effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
          key_file: z.string().default(".arbiter/anthropic.key"),
          // Larger diffs go to a person instead of being cut short.
          max_diff_chars: z.number().int().min(1000).default(200_000),
        })
        .prefault({}),
    })
    .prefault({}),
  // Rule promotion: `arbiter rulings promote` looks for groups of at least
  // min_rulings rulings in one area that are this similar, and drafts a rule
  // for each with the review agent's model. Rules stay proposals until confirmed.
  promotion: z
    .object({
      min_rulings: z.number().int().min(2).default(3),
      similarity: z.number().min(0).max(1).default(0.75),
      max_group: z.number().int().min(3).default(12),
    })
    .prefault({}),
  // The drift check: `arbiter drift` reads these files on each governed repo's
  // branch and reports text that contradicts an active ruling. Uses the review
  // agent's model and key (review.model).
  drift: z
    .object({
      include: z.array(z.string()).default(["**/*.md"]),
      exclude: z.array(z.string()).default([]),
      // Larger files are skipped and listed, rather than cut short.
      max_file_chars: z.number().int().min(1000).default(150_000),
      // Rulings sent with each file. Past this, the ones closest to the file's area are kept.
      max_rulings: z.number().int().min(10).default(400),
      // When only the rulings changed, an unchanged file is re-read only for new
      // rulings this close (cosine, local embeddings) to one of its paragraphs.
      relevance: z.number().min(0).max(1).default(0.4),
    })
    .prefault({}),
  default_area: areaSchema.prefault({ name: "general", owner: "human:owner" }),
  areas: z.array(areaSchema).default([]),
});
export type Config = z.infer<typeof configSchema>;

export function parseConfig(raw: unknown): Config {
  return configSchema.parse(raw ?? {});
}

/**
 * Where the live settings are looked for, first match wins. Your own settings
 * live outside the repo (~/.config/arbiter/arbiter.config.yaml), so a git pull
 * can't overwrite them; the repo's arbiter.config.yaml is the starting template.
 * ARBITER_CONFIG can give a list separated by ":".
 */
export function configPaths(): string[] {
  if (process.env.ARBITER_CONFIG) return process.env.ARBITER_CONFIG.split(":").filter(Boolean);
  const home = process.env.HOME ? [`${process.env.HOME}/.config/arbiter/arbiter.config.yaml`] : [];
  return [...home, "arbiter.config.yaml"];
}

/** The settings file in use, or null if none of the paths exists. */
export function configPath(): string | null {
  return configPaths().find((p) => existsSync(p)) ?? null;
}

export function loadConfig(path: string | null = configPath()): Config {
  const raw = path && existsSync(path) ? parse(readFileSync(path, "utf8")) : {};
  const config = parseConfig(raw);
  if (process.env.DATABASE_URL) config.service.database_url = process.env.DATABASE_URL;
  if (process.env.ARBITER_PORT) config.service.port = Number(process.env.ARBITER_PORT);
  if (process.env.ARBITER_HOST) config.service.host = process.env.ARBITER_HOST;
  if (process.env.ARBITER_KEY_FILE) config.service.key_file = process.env.ARBITER_KEY_FILE;
  if (process.env.ARBITER_GITHUB_KEY_FILE) config.review.private_key_file = process.env.ARBITER_GITHUB_KEY_FILE;
  if (process.env.ARBITER_ANTHROPIC_KEY_FILE) config.review.model.key_file = process.env.ARBITER_ANTHROPIC_KEY_FILE;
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
  // Files decide when they match an area: a guessed area name can't move a
  // question about src/sim/ into a laxer area. The PR check places files the
  // same way, so the receipt then covers the files it was asked about.
  for (const area of config.areas) {
    const res = area.paths.map(globToRegExp);
    if (paths.some((p) => res.some((r) => r.test(p.replace(/^\.\//, ""))))) return area;
  }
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

/** The area a path belongs to, and whether it matched one (rather than falling into the default area). */
export function areaForPath(config: Config, path: string): { area: Area; matched: boolean } {
  const area = resolveArea(config, undefined, [path]);
  return { area, matched: area !== config.default_area };
}
