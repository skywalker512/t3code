import {
  ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH,
  ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH,
  type AcpRegistryListSessionsResult,
  AcpRegistryOperationError,
} from "@t3tools/contracts/acpRegistry";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { KiroSettings } from "../settings.ts";
import { makeKiroAcpRuntime } from "./acpSupport.ts";

const MANAGEMENT_TIMEOUT = "30 seconds";
const isAcpRegistryOperationError = Schema.is(AcpRegistryOperationError);

function boundedValue(value: string | null | undefined, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function boundedText(value: string | null | undefined, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed.slice(0, maxLength);
}

export interface KiroSessionManagementInput {
  readonly settings: KiroSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
}

export const listKiroSessions = Effect.fn("KiroSessions.listSessions")(
  function* (input: KiroSessionManagementInput & { readonly cursor?: string }) {
    const runtime = yield* makeKiroAcpRuntime({
      settings: input.settings,
      environment: { ...input.environment, KIRO_NO_AUTO_UPDATE: "1" },
      cwd: input.cwd,
      clientInfo: { name: "t3-code-session-list", version: "0.0.0" },
    });
    const initialized = yield* runtime.initialize();
    const listed = yield* runtime.listSessions(input.cursor);
    if ((listed.nextCursor?.length ?? 0) > ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH) {
      return yield* new AcpRegistryOperationError({
        reason: "probe_failed",
        message: "Kiro returned a session page cursor that is too long.",
      });
    }
    const sessions = listed.sessions.slice(0, 256).flatMap((session) => {
      const sessionId = boundedValue(session.sessionId, 1_024);
      const cwd = boundedValue(session.cwd, 4_096);
      if (sessionId === undefined || cwd === undefined) return [];
      return [
        {
          sessionId,
          cwd,
          additionalDirectories: (session.additionalDirectories ?? [])
            .flatMap((directory) => {
              const bounded = boundedValue(directory, 4_096);
              return bounded === undefined ? [] : [bounded];
            })
            .slice(0, 32),
          title: boundedText(session.title, 1_024),
          updatedAt: boundedText(session.updatedAt, 128),
          importedThreadId: null,
        },
      ];
    });
    const nextCursor = listed.nextCursor ?? null;
    const isLong =
      nextCursor !== null && nextCursor.length > ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH;
    const result: AcpRegistryListSessionsResult = {
      sessions,
      nextCursor: isLong ? null : nextCursor,
      ...(isLong ? { longNextCursor: nextCursor } : {}),
      canLoad: initialized.agentCapabilities?.loadSession === true,
      canResume: initialized.agentCapabilities?.sessionCapabilities?.resume != null,
      canDelete: initialized.agentCapabilities?.sessionCapabilities?.delete != null,
    };
    return result;
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "probe_failed",
              message: "The Kiro session list request timed out.",
            }),
          ),
      }),
      Effect.mapError((cause) =>
        isAcpRegistryOperationError(cause)
          ? cause
          : new AcpRegistryOperationError({
              reason: "probe_failed",
              message: "Could not list Kiro sessions.",
              cause,
            }),
      ),
    ),
);

export const deleteKiroSession = Effect.fn("KiroSessions.deleteSession")(
  function* (input: KiroSessionManagementInput & { readonly sessionId: string }) {
    const runtime = yield* makeKiroAcpRuntime({
      settings: input.settings,
      environment: { ...input.environment, KIRO_NO_AUTO_UPDATE: "1" },
      cwd: input.cwd,
      clientInfo: { name: "t3-code-session-delete", version: "0.0.0" },
    });
    yield* runtime.deleteSession(input.sessionId);
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "session_delete_failed",
              message: "The Kiro session delete request timed out.",
            }),
          ),
      }),
      Effect.mapError((cause) =>
        isAcpRegistryOperationError(cause)
          ? cause
          : new AcpRegistryOperationError({
              reason: "session_delete_failed",
              message: "Could not delete the Kiro session.",
              cause,
            }),
      ),
    ),
);

export type KiroSessionManagementEnv = ChildProcessSpawner.ChildProcessSpawner;
