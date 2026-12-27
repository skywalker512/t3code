import { assert, describe, it } from "@effect/vitest";
import { parsePermissionRequest } from "@t3tools/provider-acp/server/runtimeModel";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { KiroSettings } from "../settings.ts";
import { kiroApprovalPresentation } from "./acpSupport.ts";
import { discoverKiroProjectAgents } from "./agents.ts";
import { discoverKiroSkills } from "./skills.ts";
import { buildInitialKiroProviderSnapshot, kiroAuthFromWhoami, withKiroCatalog } from "./status.ts";

const decodeKiroSettings = Schema.decodeEffect(KiroSettings);

describe("KiroDriver", () => {
  it.effect("reports that Kiro supports application text generation", () =>
    Effect.gen(function* () {
      const settings = yield* decodeKiroSettings({ enabled: true });
      const snapshot = yield* buildInitialKiroProviderSnapshot(settings);
      assert.strictEqual(snapshot.supportsTextGeneration, true);
    }),
  );

  // Outputs recorded from `kiro-cli whoami --format json` on Kiro CLI 2.27.0.
  it("reads the sign-in state from kiro-cli whoami", () => {
    assert.deepEqual(kiroAuthFromWhoami({ code: 1, stdout: '{"account":null}\n' }, {}), {
      status: "unauthenticated",
    });
    assert.deepEqual(
      kiroAuthFromWhoami({ code: 0, stdout: '{"accountType":"ApiKey","email":null}\n' }, {}),
      { status: "authenticated", type: "api_key", label: "Kiro API key" },
    );
    assert.deepEqual(
      kiroAuthFromWhoami(
        { code: 0, stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\n' },
        {},
      ),
      { status: "authenticated", label: "Kiro account", email: "dev@example.com" },
    );
    assert.deepEqual(kiroAuthFromWhoami({ code: 2, stdout: "error: service error" }, {}), {
      status: "unknown",
    });
    assert.deepEqual(kiroAuthFromWhoami(undefined, {}), { status: "unknown" });
  });

  it("extracts Kiro file-change approval details from _meta.kiro.files and consent resources", () => {
    const turnReview = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "turn_approval_1",
        status: "pending" as const,
        title: "Review changes",
      },
      options: [{ optionId: "accept", name: "Accept changes", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          type: "turn_approval",
          files: [
            { path: "/repo/a.ts", toolCallId: "tool-1" },
            { path: "file:///repo/a.ts", toolCallId: "tool-1" },
            { path: "/repo/b.ts", toolCallId: "tool-2" },
          ],
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(turnReview, parsePermissionRequest(turnReview)), {
      requestKind: "file-change",
      prompt: "/repo/a.ts\n/repo/b.ts",
    });

    const consentOnly = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-1", status: "pending" as const, title: "Write File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(consentOnly, parsePermissionRequest(consentOnly)), {
      requestKind: "file-change",
      prompt: "probe.txt",
    });

    const kindlessWriteWithPath = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-2",
        status: "pending" as const,
        title: "Write File",
        rawInput: { path: "probe.txt" },
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    const parsedKindlessWrite = parsePermissionRequest(kindlessWriteWithPath);
    const kindlessPresentation = kiroApprovalPresentation(
      kindlessWriteWithPath,
      parsedKindlessWrite,
    );
    assert.deepEqual(kindlessPresentation, {
      requestKind: "file-change",
      prompt: "probe.txt",
    });
    assert.equal(kindlessPresentation?.prompt ?? parsedKindlessWrite.detail, "probe.txt");

    const kindlessReadWithWhitespace = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-3", status: "pending" as const, title: "Read File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: " notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        kindlessReadWithWhitespace,
        parsePermissionRequest(kindlessReadWithWhitespace),
      ),
      {
        requestKind: "file-read",
        prompt: "Read  notes.md ",
      },
    );

    const typedReadWithTrailingWhitespace = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-4",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        typedReadWithTrailingWhitespace,
        parsePermissionRequest(typedReadWithTrailingWhitespace),
      ),
      {
        prompt: "Read notes.md ",
      },
    );

    const typedReadWithMultiplePaths = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-5",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
        locations: [{ path: "/repo/a.ts" }, { path: "/repo/b.ts" }],
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "/repo/a.ts" },
        },
      },
    };
    const parsedMultiRead = parsePermissionRequest(typedReadWithMultiplePaths);
    const multiReadPresentation = kiroApprovalPresentation(
      typedReadWithMultiplePaths,
      parsedMultiRead,
    );
    assert.equal(
      multiReadPresentation?.prompt ?? parsedMultiRead.detail,
      "Read /repo/a.ts\nRead /repo/b.ts",
    );
    assert.isUndefined(multiReadPresentation);

    const commandSubjectWithConsent = {
      sessionId: "sess-1",
      subject: { type: "command" as const, command: "git status --short", cwd: "/repo" },
      toolCall: {
        toolCallId: "tool-6",
        status: "pending" as const,
        title: "Run command",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "execute_bash",
          consent: { capability: "execute_bash", resource: "stale-resource" },
        },
      },
    };
    const parsedCommandSubject = parsePermissionRequest(commandSubjectWithConsent);
    const commandSubjectPresentation = kiroApprovalPresentation(
      commandSubjectWithConsent,
      parsedCommandSubject,
    );
    assert.equal(
      commandSubjectPresentation?.prompt ?? parsedCommandSubject.detail,
      "git status --short",
    );
    assert.isUndefined(commandSubjectPresentation);
  });

  it.effect(
    "discovers skills from ~/.agents/skills and project .agents/skills with Kiro precedence",
    () => {
      const files = new Map<string, string>([
        [
          "/home/.agents/skills/browser-skill/SKILL.md",
          "---\nname: browser-skill\ndescription: Shared agent skill\n---\n",
        ],
        [
          "/home/.agents/skills/shared-override/SKILL.md",
          "---\nname: shared-override\ndescription: From .agents\n---\n",
        ],
        [
          "/home/.kiro/skills/shared-override/SKILL.md",
          "---\nname: shared-override\ndescription: From .kiro\n---\n",
        ],
        [
          "/project/.agents/skills/repo-agent-skill/SKILL.md",
          "---\nname: repo-agent-skill\ndescription: Project .agents\n---\n",
        ],
        [
          "/project/.kiro/skills/repo-agent-skill/SKILL.md",
          "---\nname: repo-agent-skill\ndescription: Project .kiro\n---\n",
        ],
      ]);
      const dirs = new Map<string, ReadonlyArray<string>>([
        ["/home/.agents/skills", ["browser-skill", "shared-override"]],
        ["/home/.kiro/skills", ["shared-override"]],
        ["/project/.agents/skills", ["repo-agent-skill"]],
        ["/project/.kiro/skills", ["repo-agent-skill"]],
      ]);
      const notFound = (path: string) =>
        PlatformError.systemError({
          _tag: "NotFound",
          module: "FileSystem",
          method: "read",
          pathOrDescriptor: path,
        });
      const testFs = Layer.mergeAll(
        Path.layer,
        FileSystem.layerNoop({
          readDirectory: (dir) => {
            const entries = dirs.get(dir);
            return entries === undefined
              ? Effect.fail(notFound(dir))
              : Effect.succeed([...entries]);
          },
          readFileString: (file) => {
            const text = files.get(file);
            return text === undefined ? Effect.fail(notFound(file)) : Effect.succeed(text);
          },
        }),
      );
      return discoverKiroSkills({
        cwd: "/project",
        environment: { HOME: "/home" },
      }).pipe(
        Effect.tap((skills) =>
          Effect.sync(() => {
            assert.deepEqual(
              skills.map((skill) => ({
                name: skill.name,
                scope: skill.scope,
                description: skill.description,
              })),
              [
                { name: "browser-skill", scope: "user", description: "Shared agent skill" },
                { name: "shared-override", scope: "user", description: "From .kiro" },
                { name: "repo-agent-skill", scope: "project", description: "Project .kiro" },
              ],
            );
          }),
        ),
        Effect.provide(testFs),
      );
    },
  );

  it.effect("discovers project .kiro/agents/*.json and merges them into model descriptors", () => {
    const files = new Map<string, string>([
      [
        "/project/.kiro/agents/reviewer.json",
        JSON.stringify({ name: "reviewer", description: "Code reviewer agent" }),
      ],
      ["/project/.kiro/agents/invalid.json", "{not-json"],
      ["/project/.kiro/agents/notes.txt", "ignored"],
    ]);
    const dirs = new Map<string, ReadonlyArray<string>>([
      ["/project/.kiro/agents", ["reviewer.json", "invalid.json", "notes.txt"]],
    ]);
    const notFound = (path: string) =>
      PlatformError.systemError({
        _tag: "NotFound",
        module: "FileSystem",
        method: "read",
        pathOrDescriptor: path,
      });
    const testFs = Layer.mergeAll(
      Path.layer,
      FileSystem.layerNoop({
        readDirectory: (dir) => {
          const entries = dirs.get(dir);
          return entries === undefined ? Effect.fail(notFound(dir)) : Effect.succeed([...entries]);
        },
        readFileString: (file) => {
          const text = files.get(file);
          return text === undefined ? Effect.fail(notFound(file)) : Effect.succeed(text);
        },
      }),
    );
    return Effect.gen(function* () {
      const agents = yield* discoverKiroProjectAgents({ cwd: "/project" });
      assert.deepEqual(agents, [
        { id: "reviewer", label: "reviewer", description: "Code reviewer agent" },
      ]);
      const draft: Parameters<typeof withKiroCatalog>[0] = {
        skills: [],
        slashCommands: [],
        models: [
          {
            slug: "claude-sonnet-5.6",
            name: "Claude Sonnet 5.6",
            isCustom: false,
            capabilities: null,
          },
        ],
      };
      const published = withKiroCatalog(
        draft,
        { skills: [], slashCommands: [], effort: {} },
        [],
        agents,
      );
      const agentPicker = published.models[0]?.capabilities?.optionDescriptors?.find(
        (descriptor) => descriptor.id === "mode",
      );
      assert.equal(agentPicker?.type, "select");
      assert.deepEqual(
        agentPicker?.type === "select" ? agentPicker.options.map((option) => option.id) : [],
        ["vibe", "reviewer"],
      );
    }).pipe(Effect.provide(testFs));
  });
});
