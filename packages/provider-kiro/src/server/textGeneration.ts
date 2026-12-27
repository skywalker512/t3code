import { TextGenerationError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import type { KiroSettings } from "../settings.ts";
import {
  KIRO_AUTOPILOT_CONFIG_ID,
  KIRO_MODEL_CONFIG_ID,
  makeKiroAcpRuntime,
} from "./acpSupport.ts";

const TIMEOUT = "3 minutes";
const KIRO_DEFAULT_MODEL = "default";
const isTextGenerationError = Schema.is(TextGenerationError);

export interface KiroTextGenerationInput {
  readonly settings: KiroSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly defaultModel: Effect.Effect<string>;
}

export const makeKiroTextGeneration = Effect.fn("KiroTextGeneration.make")(function* (
  input: KiroTextGenerationInput,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;

  const run: TextGenerationOperations.Runner = Effect.fn("KiroTextGeneration.run")(
    function* (request) {
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-kiro-text-" });
      const runtime = yield* makeKiroAcpRuntime({
        settings: input.settings,
        environment: { ...input.environment, KIRO_NO_AUTO_UPDATE: "1" },
        cwd,
        clientInfo: { name: "t3-code-text-generation", version: "0.0.0" },
      });
      const messages = yield* Ref.make(new Map<string, string>());
      const setMessage = (messageId: string, next: (text: string) => string) =>
        Ref.update(messages, (current) =>
          new Map(current).set(messageId, next(current.get(messageId) ?? "")),
        );
      yield* runtime.handleSessionUpdate(({ update }) => {
        if (update.sessionUpdate === "agent_message" && update.content !== undefined) {
          const text = (update.content ?? [])
            .map((block) => (block.type === "text" ? block.text : ""))
            .join("");
          return setMessage(update.messageId, () => text);
        }
        if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") {
          return Effect.void;
        }
        const chunk = update.content.text;
        return setMessage(update.messageId ?? "", (text) => text + chunk);
      });
      // A hidden text-generation session must never execute tools or modify files.
      yield* runtime.handleRequestPermission(() =>
        Effect.succeed({ outcome: { outcome: "cancelled" } } as const),
      );
      const started = yield* runtime.start();
      yield* Effect.addFinalizer(() =>
        runtime
          .deleteSession(started.sessionId)
          .pipe(Effect.interruptible, Effect.timeout("5 seconds"), Effect.ignore),
      );
      // Keep Autopilot off so any attempted tool call triggers permission cancellation.
      yield* runtime.setConfigOption(KIRO_AUTOPILOT_CONFIG_ID, "off").pipe(Effect.ignore);

      const selected = request.modelSelection.model.trim();
      const requested =
        selected.length === 0 || selected === KIRO_DEFAULT_MODEL
          ? yield* input.defaultModel
          : selected;
      if (requested.length > 0) {
        yield* runtime
          .setConfigOption(KIRO_MODEL_CONFIG_ID, requested, { allowUnlistedValue: true })
          .pipe(Effect.ignore);
      }

      yield* runtime
        .prompt({ prompt: [{ type: "text", text: request.prompt }] })
        .pipe(TextGenerationOperations.timeoutResponse(request));
      const text = [...(yield* Ref.get(messages)).values()].join("").trim();
      if (text.length === 0) {
        return yield* new TextGenerationError({
          operation: request.operation,
          detail: "Kiro returned no text.",
        });
      }
      return yield* TextGenerationOperations.decodeJsonReply(request, "Kiro", text);
    },
    (effect, request) =>
      effect.pipe(
        Effect.scoped,
        Effect.timeoutOrElse({
          duration: TIMEOUT,
          orElse: () =>
            Effect.fail(
              new TextGenerationError({
                operation: request.operation,
                detail: "Kiro did not answer in time.",
              }),
            ),
        }),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation: request.operation,
                detail: "The Kiro text generation request failed.",
                cause,
              }),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fs),
      ),
  );

  return TextGenerationOperations.fromRunner(
    "KiroTextGeneration",
    TextGenerationOperations.withoutInvestigation("Kiro", run),
    { timesResponse: true },
  ) satisfies ProviderTextGeneration;
});
