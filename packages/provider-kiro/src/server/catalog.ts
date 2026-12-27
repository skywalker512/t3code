/**
 * What this instance's Kiro sessions have advertised: commands, skills and model
 * reasoning levels. Skills adapted from pingdotgg/t3code#31700 (Julius Marminge).
 */
import type { ServerProviderSkill, ServerProviderSlashCommand } from "@t3tools/contracts/server";
import { flattenSelectChoices } from "@t3tools/provider-acp/server/sessionConfig";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as EffectAcpSchema from "effect-acp/compat";

const MAX_ENTRIES = 256;
const MAX_NAME_LENGTH = 128;
const MAX_DESCRIPTION_LENGTH = 1_024;
// Anchored, then a literal `$`, so it scans the text once.
const LEADING_MENTION = /^\s*\$([A-Za-z0-9][\w:-]*)(?=\s|$)/;

export interface KiroModelEffort {
  readonly levels: ReadonlyArray<string>;
  readonly defaultLevel?: string | undefined;
}

export interface KiroLiveCatalog {
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  /** By model id; `null` for a model Kiro says takes no effort. */
  readonly effort: Readonly<Record<string, KiroModelEffort | null>>;
}

export type KiroCatalog = SubscriptionRef.SubscriptionRef<KiroLiveCatalog>;

export const makeKiroCatalog = (): Effect.Effect<KiroCatalog> =>
  SubscriptionRef.make<KiroLiveCatalog>({ skills: [], slashCommands: [], effort: {} });

/** `primary` keeps its place and wins a name both lists carry. */
export function mergeKiroSkillLists(
  primary: ReadonlyArray<ServerProviderSkill>,
  secondary: ReadonlyArray<ServerProviderSkill>,
): ReadonlyArray<ServerProviderSkill> {
  const names = new Set(primary.map((skill) => skill.name));
  return [...primary, ...secondary.filter((skill) => !names.has(skill.name))];
}

/** Replaces same-named entries in place and appends new ones; some updates carry only a few. */
function mergeByName<Entry extends { readonly name: string }>(
  current: ReadonlyArray<Entry>,
  incoming: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> {
  const merged = new Map(current.map((entry) => [entry.name, entry]));
  for (const entry of incoming) merged.set(entry.name, entry);
  return [...merged.values()].slice(0, MAX_ENTRIES);
}

const update = (catalog: KiroCatalog, next: (current: KiroLiveCatalog) => KiroLiveCatalog) =>
  SubscriptionRef.updateSome(catalog, (current) => {
    const updated = next(current);
    return Equal.equals(updated, current) ? Option.none() : Option.some(updated);
  });

const decodeKiroCommandMeta = Schema.decodeUnknownOption(
  Schema.Struct({
    kiro: Schema.Struct({
      type: Schema.optional(Schema.String),
      resource: Schema.optional(
        Schema.Struct({
          source: Schema.optional(Schema.Struct({ origin: Schema.optional(Schema.String) })),
        }),
      ),
    }),
  }),
);

/**
 * Records a session's commands. Custom agents are left to the agent picker.
 * Workspace entries are left out, since every project shares this catalog;
 * project skills come from the disk scan instead.
 */
export const recordKiroCommands = (
  catalog: KiroCatalog,
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): Effect.Effect<void> => {
  const skills: Array<ServerProviderSkill> = [];
  const slashCommands: Array<ServerProviderSlashCommand> = [];
  for (const command of commands) {
    const { name } = command;
    const meta = Option.getOrUndefined(decodeKiroCommandMeta(command._meta))?.kiro;
    if (name.length === 0 || name.length > MAX_NAME_LENGTH || name !== name.trim()) continue;
    if (meta?.type === "custom-agent" || meta?.resource?.source?.origin === "workspace") continue;
    const description = command.description.trim().slice(0, MAX_DESCRIPTION_LENGTH);
    if (meta?.type === "skill") {
      skills.push({
        name,
        ...(description ? { description } : {}),
        path: `acp://skill/${encodeURIComponent(name)}`,
        scope: "user",
        enabled: true,
      });
    } else if (name !== "compact") {
      // T3 lists its own `/compact`.
      const hint = command.input?.hint.trim();
      slashCommands.push({
        name,
        ...(description ? { description } : {}),
        ...(hint ? { input: { hint } } : {}),
      });
    }
  }
  return update(catalog, (current) => ({
    ...current,
    skills: mergeByName(current.skills, skills),
    slashCommands: mergeByName(current.slashCommands, slashCommands),
  }));
};

const decodeKiroModelMeta = Schema.decodeUnknownOption(
  Schema.Struct({
    kiro: Schema.Struct({
      hasEffort: Schema.Boolean,
      effortLevels: Schema.optional(Schema.Array(Schema.String)),
      defaultEffortLevel: Schema.optional(Schema.String),
    }),
  }),
);

/** Records the reasoning levels of every model the session's `model` option describes. */
export const recordKiroModelEffort = (
  catalog: KiroCatalog,
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
): Effect.Effect<void> => {
  const modelOption = configOptions.find(
    (option) => option.id === "model" || option.category === "model",
  );
  if (modelOption?.type !== "select") return Effect.void;
  const learned: Record<string, KiroModelEffort | null> = {};
  for (const choice of flattenSelectChoices(modelOption.options)) {
    const meta = Option.getOrUndefined(decodeKiroModelMeta(choice._meta))?.kiro;
    if (meta === undefined) continue;
    if (!meta.hasEffort) learned[choice.value] = null;
    else if (meta.effortLevels !== undefined && meta.effortLevels.length > 0) {
      learned[choice.value] = {
        levels: meta.effortLevels,
        defaultLevel: meta.defaultEffortLevel,
      };
    }
  }
  return update(catalog, (current) => ({
    ...current,
    effort: { ...current.effort, ...learned },
  }));
};

/**
 * Kiro runs a skill only from a leading `/name`, while T3's `$` picker inserts
 * `$name`. Only known skills are rewritten, so other `$` text stays as typed.
 */
export const kiroSkillCommandText = (input: {
  readonly catalog: KiroCatalog;
  readonly text: string;
  readonly diskSkills: Effect.Effect<ReadonlyArray<{ readonly name: string }>> | undefined;
}): Effect.Effect<string> => {
  const match = LEADING_MENTION.exec(input.text);
  const name = match?.[1];
  if (match === null || name === undefined) return Effect.succeed(input.text);
  return Effect.zipWith(
    SubscriptionRef.get(input.catalog),
    input.diskSkills ?? Effect.succeed([]),
    (live, disk) =>
      [...live.skills, ...disk].some((skill) => skill.name === name)
        ? `/${name}${input.text.slice(match[0].length)}`
        : input.text,
  );
};
