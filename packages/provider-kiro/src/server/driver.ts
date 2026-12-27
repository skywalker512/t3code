import { AcpRegistryOperationError } from "@t3tools/contracts/acpRegistry";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { KiroSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  makeLazyProviderAdapter,
  makeLazyProviderTextGeneration,
} from "@t3tools/provider-core/server/lazyAdapter";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import type { KiroAdapterDriverEnv } from "./adapter.ts";
import { discoverKiroProjectAgents } from "./agents.ts";
import { makeKiroCatalog } from "./catalog.ts";
import { KiroProviderCapabilities } from "./constants.ts";
import { deleteKiroSession, listKiroSessions } from "./sessions.ts";
import {
  buildInitialKiroProviderSnapshot,
  checkKiroProviderStatus,
  kiroDefaultModelId,
  withKiroCatalog,
} from "./status.ts";
import { discoverKiroSkills } from "./skills.ts";

const DRIVER_KIND = ProviderDriverKind.make("kiro");
const decodeKiroSettings = Schema.decodeSync(KiroSettings);
// Kiro updates itself in the background (`kiro-cli update` reports only), so
// T3 offers no one-click update.
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});

export type KiroDriverEnv =
  | KiroAdapterDriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | ProviderHost.ProviderHost;

export const KiroDriver: ProviderDriver<KiroSettings, KiroDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Kiro",
    supportsMultipleInstances: true,
  },
  configSchema: KiroSettings,
  defaultConfig: (): KiroSettings => decodeKiroSettings({}),
  create: Effect.fn("KiroDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
    } satisfies KiroSettings;
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const catalog = yield* makeKiroCatalog();
    const contextWindows = new Map<string, number>();
    const diskSkills = (cwd: string | undefined) =>
      discoverKiroSkills({ cwd, environment: processEnv }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    const projectAgents = (cwd: string | undefined) =>
      discoverKiroProjectAgents({ cwd }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    const applyCatalog = <
      Snapshot extends Parameters<typeof withKiroCatalog>[0] & { readonly enabled: boolean },
    >(
      current: Snapshot,
      cwd?: string,
    ) =>
      current.enabled
        ? Effect.all([SubscriptionRef.get(catalog), diskSkills(cwd), projectAgents(cwd)]).pipe(
            Effect.map(([live, skills, agents]) => withKiroCatalog(current, live, skills, agents)),
          )
        : Effect.succeed(current);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<KiroSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialKiroProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkKiroProviderStatus(effectiveConfig, processEnv, contextWindows).pipe(
        Effect.map(stampIdentity),
        Effect.flatMap((checked) => applyCatalog(checked)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
      enrichSnapshot: ({ getSnapshot, publishSnapshot }) =>
        SubscriptionRef.changes(catalog).pipe(
          Stream.runForEach(() =>
            getSnapshot.pipe(
              Effect.flatMap((current) => applyCatalog(current)),
              Effect.flatMap(publishSnapshot),
            ),
          ),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            // The cause keeps the failure; the detail reaches the snapshot, so it stays fixed.
            detail: "Failed to build Kiro snapshot.",
            cause,
          }),
      ),
    );

    const defaultModel = snapshot.getSnapshot.pipe(
      Effect.map((current) => kiroDefaultModelId(current.models)),
    );

    // "Kiro default" selects the default the snapshot read from Kiro's model list.
    const orchestrationAdapter = yield* makeLazyProviderAdapter({
      instanceId,
      driver: DRIVER_KIND,
      getCapabilities: () => Effect.succeed(KiroProviderCapabilities),
      planSelectionTransition: (transition) => Effect.succeed(acpSelectionTransition(transition)),
      loadModule: () => import("./adapter.ts"),
      create: ({ makeKiroAdapterDriver }) =>
        makeKiroAdapterDriver(defaultModel, catalog, diskSkills, contextWindows).create({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config: effectiveConfig,
        }),
    });

    const textGeneration = yield* makeLazyProviderTextGeneration({
      driver: DRIVER_KIND,
      load: Effect.promise(() => import("./textGeneration.ts")).pipe(
        Effect.flatMap(({ makeKiroTextGeneration }) =>
          makeKiroTextGeneration({
            settings: effectiveConfig,
            environment: processEnv,
            defaultModel,
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          ),
        ),
      ),
    });

    const unsupportedSessionOp = (
      reason: "logout_unsupported" | "providers_unsupported",
      message: string,
    ) => Effect.fail(new AcpRegistryOperationError({ reason, message }));

    // Folder snapshots hide the machine one, so they rescan when sessions advertise more.
    const scannedCwds = new Set<string>();
    const closed = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
    const workspaceRescans = SubscriptionRef.changes(catalog).pipe(
      Stream.map(({ skills, slashCommands }) => ({ skills, slashCommands })),
      Stream.changesWith((previous, next) => Equal.equals(previous, next)),
      Stream.drop(1),
      Stream.flatMap(() => Stream.fromIterable([...scannedCwds])),
      Stream.interruptWhen(Deferred.await(closed)),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (cwd) =>
        snapshot.getSnapshot.pipe(
          Effect.tap(() => Effect.sync(() => scannedCwds.add(cwd))),
          Effect.flatMap((current) => applyCatalog(current, cwd)),
        ),
      workspaceRescans,
      orchestrationAdapter,
      textGeneration,
      acpSessionManagement: {
        listSessions: (input) =>
          listKiroSessions({
            settings: effectiveConfig,
            environment: processEnv,
            cwd: input.cwd,
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        deleteSession: ({ cwd, sessionId }) =>
          deleteKiroSession({
            settings: effectiveConfig,
            environment: processEnv,
            cwd,
            sessionId,
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        logout: () =>
          unsupportedSessionOp(
            "logout_unsupported",
            "Sign out of Kiro CLI with `kiro-cli logout`.",
          ),
        listProviders: () =>
          unsupportedSessionOp(
            "providers_unsupported",
            "Kiro does not expose configurable ACP providers.",
          ),
        setProvider: () =>
          unsupportedSessionOp(
            "providers_unsupported",
            "Kiro does not expose configurable ACP providers.",
          ),
        disableProvider: () =>
          unsupportedSessionOp(
            "providers_unsupported",
            "Kiro does not expose configurable ACP providers.",
          ),
      },
    } satisfies ProviderInstance;
  }),
};
