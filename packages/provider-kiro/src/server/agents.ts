/**
 * Workspace `.kiro/agents/*.json` definitions, scanned without spawning a Kiro
 * session (the global `_kiro/config/template` probe runs in the server's cwd).
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const MAX_AGENT_NAME_LENGTH = 128;
const MAX_AGENT_DESCRIPTION_LENGTH = 512;

export interface KiroProjectAgent {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
}

const KiroAgentManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    description: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeKiroAgentManifest = Schema.decodeUnknownOption(KiroAgentManifest);

export const discoverKiroProjectAgents = Effect.fn("discoverKiroProjectAgents")(function* (input: {
  readonly cwd?: string | undefined;
}): Effect.fn.Return<ReadonlyArray<KiroProjectAgent>, never, FileSystem.FileSystem | Path.Path> {
  if (input.cwd === undefined) return [];
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(input.cwd, ".kiro", "agents");
  const entries = yield* fileSystem
    .readDirectory(directory)
    .pipe(Effect.orElseSucceed((): Array<string> => []));
  const byId = new Map<string, KiroProjectAgent>();
  for (const entry of entries.toSorted()) {
    if (!entry.endsWith(".json")) continue;
    const contents = yield* Effect.option(fileSystem.readFileString(path.join(directory, entry)));
    if (Option.isNone(contents)) continue;
    const parsed = Option.getOrUndefined(decodeKiroAgentManifest(contents.value));
    if (parsed === undefined) continue;
    const id = parsed.name.trim();
    if (id.length === 0 || id.length > MAX_AGENT_NAME_LENGTH) continue;
    const description = parsed.description?.replace(/\s+/g, " ").trim();
    byId.set(id, {
      id,
      label: id,
      ...(description ? { description: description.slice(0, MAX_AGENT_DESCRIPTION_LENGTH) } : {}),
    });
  }
  return [...byId.values()];
});
