// Profiles: what one agent may do, apart from the next one's. The guard's
// settings hold for every route; a profile changes them for the routes it is
// given to (`GUARD_PROFILE_<NAME>`). Three are built in, others are files.

import type { Config, GuardSettings, Mode } from "./server.ts";

export interface TextRule {
  name: string;
  text: string;
  direction: "input" | "output" | "both";
  action?: Mode;
}

/** Validate the whole list after inheritance too. A name in an alert must
 *  identify exactly one rule, even in a child profile. */
export function checkTextRules(rules: unknown): asserts rules is TextRule[] {
  if (!Array.isArray(rules) || rules.length > 32) throw new Error("text_rules takes up to 32 rules including inherited ones");
  const names = new Set<string>();
  for (const r of rules) {
    if (!isObject(r) || Object.keys(r).some((k) => !["name", "text", "direction", "action"].includes(k))) throw new Error("invalid text rule");
    if (typeof r.name !== "string" || !/^[\w-]{1,64}$/.test(r.name) || names.has(r.name)) throw new Error("text rule names must be unique, up to 64 letters, digits, - and _");
    names.add(r.name);
    if (typeof r.text !== "string" || !r.text.trim() || [...r.text].length > 200 || /[\x00-\x1f\x7f]/.test(r.text)) throw new Error("text rules take one line of 1 to 200 characters");
    if (r.direction !== "input" && r.direction !== "output" && r.direction !== "both") throw new Error("text rule direction must be input, output or both");
    if (r.action !== undefined && r.action !== "flag" && r.action !== "block") throw new Error("text rule action must be flag or block");
  }
}

/** A profile file: the engine's settings as in `GUARD_POLICY`, and what is
 *  otherwise set in `.env`. */
export interface Profile extends Partial<GuardSettings> {
  /** The profile this one adds to. */
  extends?: string;
  /** `GUARD_MODE`, `GUARD_TRUST_USER`, `GUARD_MODELS`, `GUARD_MAX_TOKENS`,
   *  `GUARD_RATE` and `GUARD_UPLOAD_HOSTS`, for this profile. */
  mode?: Mode;
  trust_user?: boolean;
  models?: string[];
  max_tokens?: number;
  rate?: number;
  upload_hosts?: string[];
}

/** None sets a mode: how to start with one is to watch it in flag mode. */
export const BUILT_IN: { [name: string]: Profile } = {
  /** Reads what strangers write — web pages, mails, webhooks — so it gets
   *  nothing worth stealing and nothing to do harm with: no files, no
   *  memory, no terminal. */
  research: {
    tool_allowlist: ["web_search", "web_extract", "vision_analyze", "clarify", "todo_list", "tool_search", "tool_describe"],
  },
  /** Everyday work. Not on the list: what outlives the conversation or
   *  reaches past it (jobs, its own skills, accounts, the desktop), and
   *  `execute_code`, whose scripts call tools the guard does not see. */
  assistant: {
    tool_allowlist: [
      "web_search", "web_extract", "read_file", "search_files", "write_file", "patch",
      "terminal", "process_manage", "memory", "session_search", "todo_list",
      "skills_list", "skill_view", "clarify", "delegate_task", "vision_analyze",
      "tool_search", "tool_describe",
    ],
  },
  /** Runs machines or writes code: every tool, MCP servers too, but the
   *  password vault, the account connections and installing plugins. */
  operator: {
    tool_allowlist: ["*"],
    tool_denylist: ["browser_vault", "manage_connections", "manage_catalog"],
  },
};

/** Settings the engine knows but has no default for. The others are the keys
 *  of `GUARD_SETTINGS`; a test holds both against the engine. */
export const NO_DEFAULT = [
  "behavioral_churn_threshold", "behavioral_persona_threshold", "behavioral_encoding_ratio_step", "behavioral_length_multiplier",
  "tool_allowlist", "tool_denylist", "tool_governance_action",
  "egress_domain_allowlist", "egress_domain_denylist", "egress_block_private_ips",
  "model_jailbreak_action", "classifier_endpoint_url", "classifier_api_key", "classifier_action", "cross_tenant_action",
  "threat_intel_feed_url", "mcp_server_allowlist", "mcp_pinned_tool_hashes", "mcp_governance_action",
  "cost_budget_usd_per_request", "cost_guard_action", "report_only_rules",
];

const isList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim().length > 0);

/** What is wrong with one entry of a profile, if anything. A profile is a
 *  lock: a misspelt one must not look shut and be open. */
function wrong(key: string, v: unknown, known: GuardSettings): string | undefined {
  if (key === "text_rules") {
    checkTextRules(v);
    return undefined;
  }
  if (key === "extends") return typeof v === "string" ? undefined : "must be a profile's name";
  if (key === "mode") return v === "flag" || v === "block" ? undefined : "must be flag or block";
  if (key === "trust_user") return typeof v === "boolean" ? undefined : "must be true or false";
  if (key === "max_tokens" || key === "rate") return Number.isSafeInteger(v) && (v as number) > 0 ? undefined : "must be a whole number above 0";
  const limit = key === "models" || key === "upload_hosts";
  if (!limit && !Object.hasOwn(known, key) && !NO_DEFAULT.includes(key)) return "is not a setting";
  if (limit || /list$|_rules$/.test(key)) {
    if (!isList(v)) return "must be a list of names";
    // To the engine an empty allow list is none at all.
    if (v.length === 0 && (key === "models" || key === "tool_allowlist")) return "is empty; leave it out, or name what is allowed";
    return undefined;
  }
  if (key.endsWith("_action")) return ["flag", "block", "sanitize"].includes(v as string) ? undefined : "must be flag, block or sanitize";
  const usual = (known as unknown as { [k: string]: unknown })[key];
  return usual === undefined || usual === null || typeof v === typeof usual ? undefined : `must be a ${typeof usual}`;
}

/** Lists add up, everything else is the child's. */
function onto(parent: Profile, child: Profile): Profile {
  const out = { ...parent, ...child } as { [k: string]: unknown };
  for (const [k, v] of Object.entries(parent)) {
    if (Array.isArray(v) && Array.isArray(out[k])) out[k] = [...new Set([...v, ...out[k] as string[]])];
  }
  return out as Profile;
}

async function load(name: string, known: GuardSettings, read: (name: string) => Promise<string>, below: string[] = []): Promise<Profile> {
  if (Object.hasOwn(BUILT_IN, name)) return BUILT_IN[name];
  // It becomes part of a path.
  if (!/^[\w-]+$/.test(name)) throw new Error(`profile "${name}": a name has letters, digits, - and _`);
  if (below.includes(name)) throw new Error(`profile "${name}" extends itself: ${[...below, name].join(" -> ")}`);
  let own: unknown;
  try {
    own = JSON.parse(await read(name));
  } catch (e) {
    throw new Error(`profile "${name}" is not built in (${Object.keys(BUILT_IN).join(", ")}) and profiles/${name}.json cannot be read: ${e instanceof Error ? e.message : e}`);
  }
  if (!own || typeof own !== "object" || Array.isArray(own)) throw new Error(`profile "${name}" must be a JSON object`);
  for (const [k, v] of Object.entries(own)) {
    const why = wrong(k, v, known);
    if (why) throw new Error(`profile "${name}": ${k} ${why}`);
  }
  const { extends: from, ...rest } = own as Profile;
  return from === undefined ? rest : onto(await load(from, known, read, [...below, name]), rest);
}

/** The guard's configuration with a profile on it. What the profile sets
 *  replaces what `.env` and `GUARD_POLICY` say — but a tool denied there
 *  stays denied. */
function apply(base: Config, name: string, p: Profile): Config {
  const { mode, trust_user, models, max_tokens, rate, upload_hosts, ...settings } = p;
  const rules = settings.text_rules ?? base.settings.text_rules;
  if (rules) {
    checkTextRules(rules);
    if (rules.length && !(settings.enable_patterns ?? base.settings.enable_patterns)) throw new Error(`profile "${name}": text rules require enable_patterns`);
  }
  const denied = base.settings.tool_denylist ?? [];
  if (!isList(denied)) throw new Error("GUARD_POLICY: tool_denylist must be a list of names");
  const lists = settings.tool_allowlist || settings.tool_denylist;
  return {
    ...base,
    profile: name,
    mode: mode ?? base.mode,
    trustUser: trust_user ?? base.trustUser,
    uploadHosts: upload_hosts?.map((h) => h.trim().toLowerCase()) ?? base.uploadHosts,
    limits: { models: models ?? base.limits?.models, maxTokens: max_tokens ?? base.limits?.maxTokens, perMinute: rate ?? base.limits?.perMinute },
    settings: {
      ...base.settings,
      ...(lists ? { enable_tool_governance: true } : {}),
      ...settings,
      tool_denylist: [...new Set([...denied, ...settings.tool_denylist ?? []])],
    },
  };
}

/** What the DLPrevent dashboard wants (`GUARD_MANAGED=1`): the file its agent
 *  on this host writes. */
export interface Managed {
  /** Counted by the dashboard; the status says which one is in force. */
  version: number;
  profiles: { [name: string]: unknown };
  /** A profile by route name, and the one for every route without. */
  routes: { [route: string]: string };
  default?: string;
}

/** Where scanned text goes, and the key for it: `.env` and the files on this
 *  host decide that, nobody who reaches the dashboard. */
const HOST_ONLY = ["classifier_endpoint_url", "classifier_api_key", "threat_intel_feed_url"];

const isObject = (v: unknown): v is { [k: string]: unknown } => !!v && typeof v === "object" && !Array.isArray(v);

/** Throws on what cannot be meant, like a profile does. */
export function managedOf(text: string): Managed {
  const bad = (why: string) => new Error(`from the dashboard: ${why}`);
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch (e) {
    throw bad(e instanceof Error ? e.message : String(e));
  }
  if (!isObject(m)) throw bad("must be a JSON object");
  const { version, profiles = {}, routes = {}, default: rest, ...more } = m;
  const stray = Object.keys(more)[0];
  if (stray !== undefined) throw bad(`${stray} is not known to this guard`);
  if (!Number.isSafeInteger(version)) throw bad("version must be a whole number");
  if (!isObject(profiles)) throw bad("profiles must be an object");
  if (!isObject(routes) || ![...Object.values(routes), rest ?? "-"].every((n) => typeof n === "string" && n.trim())) throw bad("routes and default must name profiles");
  for (const [name, p] of Object.entries(profiles)) {
    if (Object.hasOwn(BUILT_IN, name)) throw bad(`profile "${name}" is built in; give it another name`);
    const key = isObject(p) ? HOST_ONLY.find((k) => Object.hasOwn(p, k)) : undefined;
    if (key) throw bad(`profile "${name}": ${key} can only be set on the guard's host`);
  }
  return { version: version as number, profiles, routes: routes as Managed["routes"], default: rest as string | undefined };
}

const VARIABLE = "GUARD_PROFILE_";

/** The configuration of every route that has a profile, `""` for the default
 *  provider: `GUARD_PROFILE_CODER=operator` for the route `coder`,
 *  `GUARD_PROFILE_DEFAULT` for all that have none of their own. Routes with
 *  the same profile share one. What the dashboard says about a route goes
 *  before `.env`, its profile before a file of that name. Throws on what
 *  cannot be meant. */
export async function profilesOf(base: Config, env: { [k: string]: string }, read: (name: string) => Promise<string>, managed?: Managed): Promise<{ [route: string]: Config }> {
  const variable = (route: string) => VARIABLE + route.toUpperCase().replace(/-/g, "_");
  const routes = Object.keys(base.routes);
  const meant = [VARIABLE + "DEFAULT", ...routes.map(variable)];
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith("GUARD_PROFILE") && v && !meant.includes(k)) throw new Error(`${k}: no such route; one of ${meant.join(", ")}`);
  }
  const stray = Object.keys(managed?.routes ?? {}).find((r) => !routes.includes(r));
  if (stray !== undefined) throw new Error(`from the dashboard: no route "${stray}"; one of ${routes.join(", ")}`);
  const own = (name: string) => managed && Object.hasOwn(managed.profiles, name) ? Promise.resolve(JSON.stringify(managed.profiles[name])) : read(name);
  const given = (route: string) =>
    (route && ((managed && Object.hasOwn(managed.routes, route) && managed.routes[route]) || env[variable(route)])) || managed?.default || env[VARIABLE + "DEFAULT"];
  const made = new Map<string, Config>();
  const out: { [route: string]: Config } = {};
  for (const route of ["", ...routes]) {
    const name = given(route)?.trim();
    if (!name) continue;
    if (!made.has(name)) made.set(name, apply(base, name, await load(name, base.settings, own)));
    out[route] = made.get(name)!;
  }
  return out;
}

/** What is in force, and since which version of the dashboard's. */
export interface Current {
  byRoute: { [route: string]: Config };
  version?: number;
}

/** Reads the profiles again, once per call, and hands on what changed. What
 *  cannot be read or meant changes nothing: the last good ones stay. Returns
 *  what is in force and why the newest is not, if it is not. */
export function follow(start: Current, read: () => Promise<Current>, use: (next: Current) => void): () => Promise<{ now: Current; error?: string }> {
  let now = start;
  let was = JSON.stringify(start);
  return async () => {
    try {
      const next = await read();
      // Deleted, it would give way to `.env`, which may allow more.
      if (now.version !== undefined && next.version === undefined) throw new Error(`from the dashboard: the file is gone, version ${now.version} stays`);
      const is = JSON.stringify(next);
      if (is !== was) {
        use(next);
        [now, was] = [next, is];
      }
      return { now };
    } catch (e) {
      return { now, error: e instanceof Error ? e.message : String(e) };
    }
  };
}
