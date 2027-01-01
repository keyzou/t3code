import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  type GuestShareId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  GUEST_SHARE_TTL_MS,
  type GuestShareAccess,
  guestSessionCookieName,
} from "@t3tools/contracts/guestShare";
import type { GuestStreamEvent } from "@t3tools/contracts/guestStream";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  createAttachmentId,
  resolveAttachmentPath,
  resolveAttachmentPathById,
  sweepStalePendingAttachments,
} from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CloudManagedEndpointRuntime } from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import { docxFixture, docxParagraph } from "../../testkit/docxFixture.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as GuestShareService from "./GuestShareService.ts";
import * as GuestHttp from "./http.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for guest shares"),
} satisfies ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const makeLayerOrchestration = (
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
  getCapabilities: ProviderAdapter.ProviderAdapter["Service"]["getCapabilities"] = adapter.getCapabilities,
) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "guest-share-service" },
      ProviderAdapterRegistry.layerFromAdapters([{ ...adapter, getCapabilities }]),
      { databaseLayer: layerDatabase, runEffectWorker: false, settings },
    ),
  );

const layerConnect = (getHostname: Effect.Effect<string | null>) =>
  Layer.succeed(
    CloudManagedEndpointRuntime,
    CloudManagedEndpointRuntime.of({
      applyConfig: () => Effect.succeed({ status: "disabled" }),
      inspectConnector: Effect.map(getHostname, (value) => ({
        pid: 1,
        readyConnections: 1,
        hostname: value,
        origin: null,
        protocol: "http2",
        connectedOrConfiguredAt: Effect.succeed(0),
        tunnelChanged: Effect.succeed(false),
      })),
      readinessChanged: Stream.empty,
      recoveryRequests: Stream.empty,
      requestRecovery: () => Effect.void,
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.empty,
      tunnelWanted: Stream.empty,
      withLinkStateLock: (effect) => effect,
    }),
  );
const layerProviders = ProviderRegistry.layerEmpty;
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-guest-share-" });
// The real cleanup also closes terminals, previews and devices; these tests only need the files gone.
const layerCleanup = Layer.effect(
  ResourceCleanupService.ResourceCleanupService,
  Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    return {
      cleanupScheduledTasks: () => Effect.void,
      cleanupTerminals: () => Effect.void,
      cleanupPreviews: () => Effect.void,
      cleanupDevices: () => Effect.void,
      cleanupAttachments: (attachmentIds) =>
        Effect.forEach(
          attachmentIds,
          (attachmentId) => {
            const path = resolveAttachmentPathById({ attachmentsDir, attachmentId });
            return path === null ? Effect.void : fileSystem.remove(path).pipe(Effect.orDie);
          },
          { discard: true },
        ),
    };
  }),
).pipe(
  Layer.provide(layerConfig),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerAnalytics = Layer.succeed(
  AnalyticsService.AnalyticsService,
  makeTestAnalytics(() => Effect.succeed(true)),
);
const makeLayerTest = (
  getHostname: Effect.Effect<string | null> = Effect.succeed("env.t3.test"),
  layerOrchestration = makeLayerOrchestration(),
) =>
  GuestShareService.layer.pipe(
    Layer.provideMerge(
      CommandOutputHub.layer.pipe(
        Layer.provideMerge(layerOrchestration.pipe(Layer.provide(layerCleanup))),
      ),
    ),
    Layer.provide(layerProviders),
    Layer.provideMerge(ServerSettings.layerTest({ guestSharingEnabled: true })),
    Layer.provide(layerConnect(getHostname)),
    Layer.provide(layerAnalytics),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
const layerTest = makeLayerTest();

const threadId = ThreadId.make("thread:guest-share-service");

const shareThreadFor = Effect.fn(function* (threadId: ThreadId, access?: GuestShareAccess) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:guest-share-service"),
    title: "Review me",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const guestShares = yield* GuestShareService.GuestShareService;
  const { url } = yield* guestShares.create({
    threadId,
    ...(access === undefined ? {} : { access }),
  });
  assert.isTrue(url.startsWith("https://env.t3.test/guest#"));
  const credential = url.slice(url.indexOf("#") + 1);
  return { orchestrator, guestShares, credential };
});
const shareThread = shareThreadFor(threadId);

it.effect("spends an invite once and ends the guest stream when the owner stops sharing", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const again = yield* Effect.exit(guestShares.redeem({ credential, name: "Eve" }));
    assert.isTrue(Exit.isFailure(again));
    // The browser that joined can come back without the spent invite.
    assert.isTrue(Exit.isSuccess(yield* Effect.exit(guestShares.check(session))));
    // An invite token is not a session token.
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.stream(credential))));

    const events = yield* guestShares.stream(session);
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-guest-share"),
      threadId,
    });
    const received = Array.from(yield* Stream.runCollect(events));
    assert.deepEqual(
      received.map((event) => (event.type === "thread" ? event.item.kind : event.type)),
      ["view", "snapshot", "ended"],
    );
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.stream(session))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.check(session))));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("streams the owner's thread events after the share and a snapshot", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const events = yield* guestShares.stream(session);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-message"),
      threadId,
      messageId: MessageId.make("message:owner"),
      text: "Fix the login bug",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-after-message"),
      threadId,
    });
    const received = Array.from(yield* Stream.runCollect(events));
    assert.equal(received.at(-1)?.type, "ended");
    const turnItems = received.flatMap((event) =>
      event.type === "thread" &&
      event.item.kind === "event" &&
      event.item.event.type === "turn-item.updated"
        ? [event.item.event.payload]
        : [],
    );
    assert.deepEqual(
      turnItems.flatMap((item) => (item.type === "user_message" ? [item.text] : [])),
      ["Fix the login bug"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("starts a stream with the runs and items already in the thread", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-message-before"),
      threadId,
      messageId: MessageId.make("message:before"),
      text: "Fix the login bug",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const [view, snapshot] = Array.from(
      yield* Stream.runCollect(Stream.take(yield* guestShares.stream(session), 2)),
    );
    assert.equal(view?.type, "view");
    if (snapshot?.type !== "thread" || snapshot.item.kind !== "snapshot") {
      return assert.fail("Expected the thread snapshot second.");
    }
    assert.equal(snapshot.item.projection.runs.length, 1);
    assert.include(
      snapshot.item.projection.visibleTurnItems.map((row) => row.item.type),
      "user_message",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("redeems only a short invite whose signature and share id are both current", () =>
  Effect.gen(function* () {
    const { guestShares, credential: replaced } = yield* shareThread;
    const { url } = yield* guestShares.create({ threadId });
    const credential = url.slice(url.indexOf("#") + 1);
    assert.match(credential, /^[\w-]{22}\.[\w-]{22}$/);

    const [shareId, signature] = credential.split(".");
    const tampered = `${shareId}.${signature!.startsWith("A") ? "B" : "A"}${signature!.slice(1)}`;
    for (const rejected of [tampered, replaced]) {
      const error = yield* Effect.flip(guestShares.redeem({ credential: rejected, name: "Eve" }));
      assert.equal(error.reason, "invalid");
    }
    assert.isTrue(
      Exit.isSuccess(yield* Effect.exit(guestShares.redeem({ credential, name: "Sam" }))),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("closes an open guest stream when T3 Connect stops serving the link's host", () =>
  Effect.gen(function* () {
    const hostname = yield* Ref.make<string | null>("env.t3.test");
    yield* Effect.gen(function* () {
      const { guestShares, credential } = yield* shareThread;
      const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
      const collecting = yield* Stream.runCollect(yield* guestShares.stream(session)).pipe(
        Effect.forkChild,
      );
      yield* Ref.set(hostname, null);
      yield* TestClock.adjust("30 seconds");
      // No `ended`: the browser reconnects, and the host check refuses it while Connect is gone.
      const received = Array.from(yield* Fiber.join(collecting));
      assert.deepEqual(
        received.map((event) => (event.type === "thread" ? event.item.kind : event.type)),
        ["view", "snapshot"],
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.stream(session))));
      yield* Ref.set(hostname, "env.t3.test");
      assert.isTrue(Exit.isSuccess(yield* Effect.exit(guestShares.stream(session))));
    }).pipe(Effect.provide(makeLayerTest(Ref.get(hostname))));
  }),
);

it.effect("coalesces concurrent connector checks and keeps retried waiters interruptible", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const gate = yield* Ref.make<Deferred.Deferred<string | null> | null>(null);
    const probe = Effect.gen(function* () {
      yield* Ref.update(calls, (n) => n + 1);
      const currentGate = yield* Ref.get(gate);
      return currentGate === null ? "env.t3.test" : yield* Deferred.await(currentGate);
    });
    yield* Effect.gen(function* () {
      const { guestShares, credential } = yield* shareThread;
      const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });

      // 1) Concurrent checks share a single in-flight probe.
      const firstGate = yield* Deferred.make<string | null>();
      yield* Ref.set(gate, firstGate);
      yield* Ref.set(calls, 0);
      const batch = yield* Effect.forkChild(
        Effect.all(
          [guestShares.check(session), guestShares.check(session), guestShares.check(session)],
          { concurrency: "unbounded" },
        ),
      );
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(calls), 1);
      yield* Deferred.succeed(firstGate, "env.t3.test");
      yield* Fiber.join(batch);
      assert.equal(yield* Ref.get(calls), 1);

      // 2) If the leading check is interrupted, the waiter retries and stays interruptible.
      const leaderGate = yield* Deferred.make<string | null>();
      yield* Ref.set(gate, leaderGate);
      yield* Ref.set(calls, 0);
      const leader = yield* Effect.forkChild(guestShares.check(session));
      yield* Effect.yieldNow;
      const waiter = yield* Effect.forkChild(guestShares.check(session));
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(calls), 1);
      const retryGate = yield* Deferred.make<string | null>();
      yield* Ref.set(gate, retryGate);
      yield* Fiber.interrupt(leader);
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(calls), 2);
      yield* Fiber.interrupt(waiter);
      const exit = yield* Fiber.await(waiter);
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(Effect.provide(makeLayerTest(probe)));
  }),
);

it.effect(
  "encodes live streaming updates as fused text-delta frames when textDeltas is enabled",
  () =>
    Effect.gen(function* () {
      const { orchestrator, guestShares, credential } = yield* shareThread;
      const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
      const eventSink = yield* EventSink.EventSinkV2;
      const runId = yield* ownerRun;
      const now = yield* DateTime.now;
      const messageId = MessageId.make("msg:delta");
      const itemId = TurnItemId.make("item:delta");

      const collecting = yield* Stream.runCollect(
        yield* guestShares.stream(session, {
          compactTurnItems: true,
          dedupeBodies: true,
          compactIds: true,
          textDeltas: true,
          compactItemBodies: true,
          pruneOffWindowMessages: true,
        }),
      ).pipe(Effect.forkChild);
      yield* Effect.yieldNow;

      const writeChunk = (index: number, text: string, streaming: boolean) =>
        eventSink.write({
          events: [
            {
              id: EventId.make(`evt:delta-msg-${index}`),
              type: "message.updated",
              threadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: messageId,
                threadId,
                runId,
                nodeId: null,
                role: "assistant",
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
                streaming,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make(`evt:delta-item-${index}`),
              type: "turn-item.updated",
              threadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: itemId,
                threadId,
                runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 10,
                type: "assistant_message",
                messageId,
                text,
                streaming,
                status: streaming ? "running" : "completed",
                title: null,
                startedAt: now,
                completedAt: streaming ? null : now,
                updatedAt: now,
              },
            },
          ],
        });

      yield* writeChunk(1, "Hello ", true);
      yield* TestClock.adjust("60 millis");
      yield* writeChunk(2, "Hello world!", false);
      yield* TestClock.adjust("60 millis");
      yield* orchestrator.dispatch({
        type: "thread.guest-share.close",
        commandId: CommandId.make("close:delta"),
        threadId,
      });

      const received = Array.from(yield* Fiber.join(collecting));
      const deltas = received.flatMap((event) =>
        event.type === "thread" && event.item.kind === "text-delta" ? [event.item] : [],
      );
      assert.equal(deltas.length, 1);
      const delta = deltas[0]!;
      if (delta.target !== "message") {
        return assert.fail(`Expected a message text-delta, got ${delta.target}`);
      }
      assert.equal(delta.offset, 6);
      assert.equal(delta.chunk, "world!");
      assert.equal(delta.done, true);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses new links and every guest request while the beta is off", () =>
  Effect.gen(function* () {
    const { guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const collecting = yield* Stream.runCollect(yield* guestShares.stream(session)).pipe(
      Effect.forkChild,
    );
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ guestSharingEnabled: false });
    // An open stream closes at the next access check.
    yield* TestClock.adjust("30 seconds");
    yield* Fiber.join(collecting);
    assert.equal((yield* Effect.flip(guestShares.create({ threadId }))).reason, "disabled");
    assert.equal((yield* Effect.flip(guestShares.check(session))).reason, "inactive");
    // Turning it back on lets the same guest back in.
    yield* settings.updateSettings({ guestSharingEnabled: true });
    assert.isTrue(Exit.isSuccess(yield* Effect.exit(guestShares.check(session))));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ends an open guest stream when the link expires", () =>
  Effect.gen(function* () {
    const { guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const collecting = yield* Stream.runCollect(yield* guestShares.stream(session)).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust("25 hours");
    const received = Array.from(yield* Fiber.join(collecting));
    assert.equal(received.at(-1)?.type, "ended");
  }).pipe(Effect.provide(layerTest)),
);

const ownerRun = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("owner-message-for-command"),
    threadId,
    messageId: MessageId.make("message:command"),
    text: "Build it",
    attachments: [],
    dispatchMode: { type: "defer_start" },
    createdBy: "user",
    creationSource: "web",
  });
  const { runs } = (yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 10 }))
    .projection;
  return runs[0]!.id;
});

const writeItem = (
  id: string,
  fields:
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
        "type" | "status" | "input" | "output" | "savedOutputPath"
      >
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "file_change" }>,
        "type" | "status" | "fileName" | "diffStr" | "oldStr" | "newStr"
      >
    | Pick<
        Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
        "type" | "status" | "toolName" | "input" | "output"
      >,
) =>
  Effect.gen(function* () {
    const runId = yield* ownerRun;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:${id}`),
          type: "turn-item.updated",
          threadId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(id),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: null,
            startedAt: now,
            completedAt: fields.status === "running" ? null : now,
            updatedAt: now,
            ...fields,
          },
        },
      ],
    });
    return TurnItemId.make(id);
  });

it.effect("gives the guest a command's detail and output, but no file diffs", () =>
  Effect.gen(function* () {
    const { guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const command = yield* writeItem("item:command", {
      type: "command_execution",
      status: "completed",
      input: "ls /work/src",
      output: "/work/src/auth.ts\n",
      savedOutputPath: "/home/private/tool-results/log.txt",
    });

    const detail = (yield* guestShares.item(session, command)).item;
    assert.deepInclude(detail, {
      input: "ls /work/src",
      output: "/work/src/auth.ts\n",
      savedOutputPath: null,
    });
    const edit = yield* writeItem("item:edit", {
      type: "file_change",
      status: "completed",
      fileName: "src/auth.ts",
      diffStr: "-const token = 1;\n+const token = 2;\n",
    });
    const write = yield* writeItem("item:write", {
      type: "file_change",
      status: "completed",
      fileName: "src/config.ts",
      oldStr: "",
      newStr: "export const key = 1;\n",
    });
    for (const [id, fileName] of [
      [edit, "src/auth.ts"],
      [write, "src/config.ts"],
    ] as const) {
      const change = (yield* guestShares.item(session, id)).item;
      assert.deepInclude(change, { type: "file_change", fileName });
      assert.doesNotHaveAnyKeys(change, ["diffStr", "oldStr", "newStr"]);
    }
    const frames = Array.from(
      yield* Stream.runCollect(yield* guestShares.commandOutput(session, command)),
    );
    assert.deepEqual(frames, [
      {
        kind: "replace",
        text: "/work/src/auth.ts\n",
        savedOutputPath: null,
        truncated: false,
        running: false,
      },
    ]);
    // Only with a session, and only for an item of this thread.
    const refused: ReadonlyArray<Effect.Effect<unknown, GuestShareService.GuestShareAccessError>> =
      [
        guestShares.item(credential, command),
        guestShares.commandOutput(credential, command),
        guestShares.item(session, "item:elsewhere"),
      ];
    for (const request of refused) {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(request)));
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("gives the guest a failed edit without the text it tried to write", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const failedEdit = (id: string) =>
      writeItem(id, {
        type: "file_change",
        status: "failed",
        fileName: "src/auth.ts",
        diffStr: "-const token = 1;\n+const token = 2;\n",
      });
    const before = yield* failedEdit("item:failed-before");

    const events = yield* guestShares.stream(session);
    const during = yield* failedEdit("item:failed-during");
    const detail = (yield* guestShares.item(session, before)).item;
    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-after-failed-edit"),
      threadId,
    });
    const received = Array.from(yield* Stream.runCollect(events));
    const changes = received.flatMap((event) => {
      if (event.type !== "thread") return [];
      if (event.item.kind === "snapshot") {
        return [
          ...event.item.projection.turnItems,
          ...event.item.projection.visibleTurnItems.map((row) => row.item),
        ];
      }
      return event.item.kind === "event" && event.item.event.type === "turn-item.updated"
        ? [event.item.event.payload]
        : [];
    });
    const failed = changes.filter((item) => item.type === "file_change");
    assert.includeMembers(
      failed.map((item) => item.id),
      [before, during],
    );
    for (const change of [...failed, detail]) {
      assert.deepInclude(change, { status: "failed", fileName: "src/auth.ts" });
      assert.doesNotHaveAnyKeys(change, ["diffStr", "oldStr", "newStr"]);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("pages the guest back through turns older than the stream's snapshot", () =>
  Effect.gen(function* () {
    const { guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const runId = yield* ownerRun;
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const shot = `${directory}/old.png`;
    yield* fileSystem.writeFile(shot, PNG);
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const base = { threadId, runId, nodeId: null, providerThreadId: null, providerTurnId: null };
    const turnItem = (id: string, ordinal: number, payload: object) => ({
      id: EventId.make(`event:${id}`),
      type: "turn-item.updated" as const,
      threadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        ...base,
        id: TurnItemId.make(id),
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        title: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        messageId: MessageId.make(id),
        ...payload,
      } as OrchestrationV2TurnItem,
    });
    yield* eventSink.write({
      events: [
        turnItem("item:old-edit", 1, {
          type: "file_change",
          status: "failed",
          fileName: "src/auth.ts",
          diffStr: "-const token = 1;\n+const token = 2;\n",
        }),
        turnItem("item:old-image", 2, {
          type: "assistant_message",
          text: `![Old](${shot})`,
          streaming: false,
        }),
        ...Array.from({ length: 30 }, (_, index) =>
          turnItem(`item:ask-${index}`, index + 3, {
            type: "user_message",
            text: `Ask ${index}`,
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            attachments: [],
          }),
        ),
      ],
    });

    const [, opening] = Array.from(
      yield* Stream.runCollect(Stream.take(yield* guestShares.stream(session), 2)),
    );
    if (opening?.type !== "thread" || opening.item.kind !== "snapshot") {
      return assert.fail("Expected the thread snapshot second.");
    }
    const ids = (rows: ReadonlyArray<{ readonly sourceItemId: string }>) =>
      rows.map((row) => row.sourceItemId);
    assert.notInclude(ids(opening.item.projection.visibleTurnItems), "item:old-image");
    let cursor = opening.item.historyCursor ?? null;
    assert.isNotNull(cursor);
    // The page has not shown the old reply yet, so its image does not load.
    assert.equal((yield* Effect.flip(guestShares.media(session, shot))).reason, "unavailable");
    // Only a session pages.
    assert.isTrue(Exit.isFailure(yield* Effect.exit(guestShares.history(credential, cursor!))));

    const older: Array<string> = [];
    while (cursor !== null) {
      const page: OrchestrationV2ThreadHistoryPage = yield* guestShares.history(session, cursor);
      older.push(...ids(page.items));
      for (const { item } of page.items) assert.notProperty(item, "diffStr");
      cursor = page.hasMoreHistory ? page.nextCursor : null;
    }
    assert.includeMembers(older, ["item:old-image", "item:old-edit"]);
    assert.deepStrictEqual(yield* guestShares.media(session, shot), {
      path: shot,
      mimeType: "image/png",
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect.each(["thread.guest-share.close", "thread.archive"] as const)(
  "ends a running command's output on %s",
  (type) =>
    Effect.gen(function* () {
      const { orchestrator, guestShares, credential } = yield* shareThread;
      const commandOutputs = yield* CommandOutputHub.CommandOutputHub;
      const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
      const command = yield* writeItem("item:running", {
        type: "command_execution",
        status: "running",
        input: "ls /work/src",
        output: "before-close\n",
      });
      const opened = yield* Deferred.make<void>();
      const collecting = yield* (yield* guestShares.commandOutput(session, command)).pipe(
        Stream.tap(() => Deferred.succeed(opened, undefined)),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(opened);
      // Let the periodic revocation fiber finish its initial open-share check and enter its 30s wait.
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type,
        commandId: CommandId.make(`${type}-during-command`),
        threadId,
      });
      yield* commandOutputs.append({ threadId, itemId: command, chunk: "SECRET_AFTER_CLOSE\n" });
      yield* TestClock.adjust("1 second");
      const endedBeforeRecheck = collecting.pollUnsafe() !== undefined;
      // Advance past the fallback poll so an unpatched server finishes cleanly and fails on the leak assertion.
      yield* TestClock.adjust("30 seconds");
      const frames = Array.from(yield* Fiber.join(collecting));
      assert.isFalse(frames.some((frame) => frame.text.includes("SECRET_AFTER_CLOSE")));
      assert.isTrue(endedBeforeRecheck);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(guestShares.commandOutput(session, command))),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("ends a running command's output when the link expires, before the next recheck", () =>
  Effect.gen(function* () {
    const { guestShares, credential } = yield* shareThread;
    const { token: session } = yield* guestShares.redeem({ credential, name: "Sam" });
    const command = yield* writeItem("item:running", {
      type: "command_execution",
      status: "running",
      input: "ls /work/src",
      output: "before-expiry\n",
    });
    // Opening 10s after the share puts the 30s rechecks at 10s past each half minute, off the expiry.
    yield* TestClock.adjust("10 seconds");
    const opened = yield* Deferred.make<void>();
    const collecting = yield* (yield* guestShares.commandOutput(session, command)).pipe(
      Stream.tap(() => Deferred.succeed(opened, undefined)),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* Deferred.await(opened);
    yield* TestClock.adjust(GUEST_SHARE_TTL_MS - 10_000 - 1);
    assert.isUndefined(collecting.pollUnsafe());
    yield* TestClock.adjust(2);
    assert.isDefined(collecting.pollUnsafe());
  }).pipe(Effect.provide(layerTest)),
);

const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13);
const MIB = 1024 * 1024;

/** Files as the multipart parser leaves them: on disk, with the browser's name and type. */
const uploadsOf = Effect.fn(function* (
  files: ReadonlyArray<{
    readonly name: string;
    readonly contentType: string;
    readonly bytes: Uint8Array;
  }>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = yield* fileSystem.makeTempDirectoryScoped();
  return yield* Effect.forEach(files, (file, index) => {
    const path = `${directory}/${index}`;
    return fileSystem
      .writeFile(path, file.bytes)
      .pipe(Effect.as({ name: file.name, contentType: file.contentType, path }));
  });
});
const png = (name: string, sizeBytes = PNG.length) => {
  const bytes = new Uint8Array(sizeBytes);
  bytes.set(PNG);
  return { name, contentType: "image/png", bytes };
};

/** Every stored attachment file. */
const storedFiles = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readDirectory(attachmentsDir).pipe(Effect.orElseSucceed(() => []));
});

const joinGuest = Effect.fn(function* (access?: GuestShareAccess) {
  const shared = yield* shareThreadFor(threadId, access);
  const { token: session, shareId } = yield* shared.guestShares.redeem({
    credential: shared.credential,
    name: "Sam",
  });
  return { ...shared, session, shareId };
});
const joinedGuest = joinGuest();

const waitingMessages = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
  return thread.guestShare?.messages ?? [];
});

it.effect("refuses too many files, too many bytes, and images that are not what they say", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinedGuest;
    const before = yield* storedFiles;
    const refused = [
      ["too_many_files", [1, 2, 3, 4, 5].map((index) => png(`${index}.png`))],
      ["too_large", [png("big.png", 10 * MIB + 1)]],
      ["unsupported_file", [{ name: "logo.svg", contentType: "image/svg+xml", bytes: PNG }]],
      [
        "unsupported_file",
        [{ name: "page.png", contentType: "image/png", bytes: new TextEncoder().encode("<html>") }],
      ],
      [
        "unsupported_file",
        [{ name: "empty.txt", contentType: "text/plain", bytes: new Uint8Array() }],
      ],
    ] as const;
    for (const [reason, files] of refused) {
      const error = yield* Effect.flip(
        guestShares.submit(session, { shareId, text: "Look" }, yield* uploadsOf(files)),
      );
      assert.equal(error.reason, reason);
    }
    // Nothing is kept from a refused message, and no message waits.
    assert.deepEqual(yield* storedFiles, before);
    assert.deepEqual(yield* waitingMessages, []);

    const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const notes = docxFixture(docxParagraph("Available"));
    yield* guestShares.submit(
      session,
      { shareId, text: "" },
      yield* uploadsOf([
        png("screen.png"),
        // A direction override would make this name read as a PDF.
        {
          name: "notes\u202Efdp.html",
          contentType: "text/html",
          bytes: new TextEncoder().encode("<b>"),
        },
        {
          name: "notes.docx",
          contentType: DOCX_MIME,
          bytes: notes,
        },
      ]),
    );
    const [message] = yield* waitingMessages;
    assert.deepEqual(
      message?.attachments?.map(({ type, name, mimeType, sizeBytes }) => ({
        type,
        name,
        mimeType,
        sizeBytes,
      })),
      [
        { type: "image", name: "screen.png", mimeType: "image/png", sizeBytes: PNG.length },
        { type: "file", name: "notes_fdp.html", mimeType: "text/html", sizeBytes: 3 },
        { type: "file", name: "notes.docx", mimeType: DOCX_MIME, sizeBytes: notes.length },
      ],
    );
    // Agents read a guest's documents through the same extracted text as the owner's uploads.
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const document = resolveAttachmentPath({
      attachmentsDir,
      attachment: message!.attachments![2]!,
    });
    assert.isNotNull(document);
    const extracted = yield* DocumentText.resolveExtractedTextPath(document);
    assert.isDefined(extracted);
    assert.include(yield* (yield* FileSystem.FileSystem).readFileString(extracted), "Available");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("deletes a waiting message's files when the owner dismisses it or stops sharing", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, session, shareId } = yield* joinedGuest;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* guestShares.submit(
      session,
      { shareId, text: "First" },
      yield* uploadsOf([png("a.png")]),
    );
    yield* guestShares.submit(
      session,
      { shareId, text: "Second" },
      yield* uploadsOf([png("b.png")]),
    );
    const [first, second] = yield* waitingMessages;
    const fileOf = (message: typeof first) => message!.attachments![0]!.id;
    const stored = yield* storedFiles;
    assert.isTrue(stored.some((entry) => entry.startsWith(fileOf(first))));

    yield* orchestrator.dispatch({
      type: "thread.guest-message.dismiss",
      commandId: CommandId.make("dismiss-first"),
      threadId,
      guestMessageId: first!.id,
    });
    yield* worker.drain();
    const afterDismiss = yield* storedFiles;
    assert.isFalse(afterDismiss.some((entry) => entry.startsWith(fileOf(first))));
    assert.isTrue(afterDismiss.some((entry) => entry.startsWith(fileOf(second))));
    // A dismissed message's file is no longer the guest's to load.
    assert.isTrue(
      Exit.isFailure(yield* Effect.exit(guestShares.attachment(session, fileOf(first)))),
    );

    yield* orchestrator.dispatch({
      type: "thread.guest-share.close",
      commandId: CommandId.make("close-with-files"),
      threadId,
    });
    yield* worker.drain();
    assert.isFalse((yield* storedFiles).some((entry) => entry.startsWith(fileOf(second))));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("sends a guest's files as the guest's message and keeps them the guest's to load", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, session, shareId } = yield* joinedGuest;
    yield* guestShares.submit(
      session,
      { shareId, text: "See this" },
      yield* uploadsOf([png("a.png")]),
    );
    const [message] = yield* waitingMessages;
    const pending = message!.attachments!;
    // Served while it waits.
    const served = yield* guestShares.attachment(session, pending[0]!.id);
    assert.equal(served.attachment.mimeType, "image/png");

    // The day-old pending-upload sweep leaves a waiting guest's files alone.
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    // Any pending upload counts as stale at the end of time.
    sweepStalePendingAttachments({ attachmentsDir, nowMs: Number.MAX_SAFE_INTEGER });
    const copied = pending[0]!;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send-guest-files"),
      threadId,
      messageId: MessageId.make("message:guest-files"),
      guestMessageId: message!.id,
      text: "",
      attachments: [copied],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const items = (yield* orchestrator.getThreadSnapshotWindow(threadId, {
      rowLimit: 20,
    })).projection.visibleTurnItems.map((entry) => entry.item);
    const sent = items.find(
      (item) => item.type === "user_message" && item.context?.guest?.guestMessageId === message!.id,
    );
    assert.deepInclude(sent, { attachments: [copied] });
    if (sent?.type !== "user_message") return;
    assert.deepEqual(sent.context?.guest, {
      guestMessageId: message!.id,
      name: "Sam",
      text: "See this",
      shareId,
    });
    // The guest loads the thread's copy from their own row.
    const fromRow = yield* guestShares.attachment(session, copied.id);
    assert.equal(fromRow.attachment.id, copied.id);

    // Still theirs after their share's message list has trimmed it away.
    for (let index = 0; index < 21; index += 1) {
      yield* guestShares.submit(session, { shareId, text: `note ${index}` }, []);
      const [waiting] = (yield* waitingMessages).filter((next) => next.status === "pending");
      yield* orchestrator.dispatch({
        type: "thread.guest-message.dismiss",
        commandId: CommandId.make(`dismiss-note-${index}`),
        threadId,
        guestMessageId: waiting!.id,
      });
    }
    assert.isFalse((yield* waitingMessages).some((next) => next.id === message!.id));
    assert.equal((yield* guestShares.attachment(session, copied.id)).attachment.id, copied.id);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("serves the shared thread's files to its guest, never another thread's", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, session } = yield* joinedGuest;
    // Another thread's guest attaches a file.
    const other = yield* shareThreadFor(ThreadId.make("thread:other-share"));
    const otherGuest = yield* guestShares.redeem({ credential: other.credential, name: "Eve" });
    yield* guestShares.submit(
      otherGuest.token,
      { shareId: otherGuest.shareId, text: "Mine" },
      yield* uploadsOf([png("eve.png")]),
    );
    const { thread: otherThread } = yield* orchestrator.getThreadRecords(
      ThreadId.make("thread:other-share"),
      [],
    );
    const othersFile = otherThread.guestShare!.messages[0]!.attachments![0]!.id;
    assert.isTrue(
      Exit.isSuccess(yield* Effect.exit(guestShares.attachment(otherGuest.token, othersFile))),
    );

    // The owner sends a message with an image of their own.
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const ownerImage = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "secret.png",
      mimeType: "image/png",
      sizeBytes: PNG.length,
    };
    yield* fileSystem.writeFile(
      resolveAttachmentPath({ attachmentsDir, attachment: ownerImage })!,
      PNG,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-image"),
      threadId,
      messageId: MessageId.make("message:owner-image"),
      text: "My screen",
      attachments: [ownerImage],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });

    // Finding a file must not decode the rest of the thread: this row fails if it is decoded.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-unrelated"),
      threadId,
      messageId: MessageId.make("message:owner-unrelated"),
      text: "Unrelated",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_messages
      SET payload_json = json_remove(payload_json, '$.role')
      WHERE message_id = 'message:owner-unrelated'
    `;

    // The guest sees the thread as the owner does, files included.
    assert.equal(
      (yield* guestShares.attachment(session, ownerImage.id)).attachment.id,
      ownerImage.id,
    );
    for (const id of [othersFile, "pending-missing"]) {
      const error = yield* Effect.flip(guestShares.attachment(session, id));
      assert.equal(error.reason, "unavailable");
    }
    // Nor with the other share's id on this page.
    assert.equal(
      (yield* Effect.flip(
        guestShares.submit(session, { shareId: otherGuest.shareId, text: "x" }, []),
      )).reason,
      "stale_page",
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("gives a fork's guest the files on messages the fork shows from its source", () =>
  Effect.gen(function* () {
    const { orchestrator } = yield* shareThread;
    const guestShares = yield* GuestShareService.GuestShareService;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const ownerImage = Effect.fn(function* (name: string) {
      const image = {
        type: "image" as const,
        id: ChatAttachmentId.make(createAttachmentId(threadId)!),
        name,
        mimeType: "image/png",
        sizeBytes: PNG.length,
      };
      yield* fileSystem.writeFile(
        resolveAttachmentPath({ attachmentsDir, attachment: image })!,
        PNG,
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`owner:${name}`),
        threadId,
        messageId: MessageId.make(`message:${name}`),
        text: name,
        attachments: [image],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      return image;
    });
    const inherited = yield* ownerImage("before.png");
    const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("event:run-done"),
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
    const forkId = ThreadId.make("thread:guest-share-fork");
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork"),
      sourceThreadId: threadId,
      targetThreadId: forkId,
      sourcePoint: { type: "run", runId: run.id },
      createdBy: "user",
      creationSource: "web",
    });
    const later = yield* ownerImage("after.png");
    const { url } = yield* guestShares.create({ threadId: forkId });
    const { token: session } = yield* guestShares.redeem({
      credential: url.slice(url.indexOf("#") + 1),
      name: "Sam",
    });

    assert.equal(
      (yield* guestShares.attachment(session, inherited.id)).attachment.id,
      inherited.id,
    );
    // The source's messages after the fork point are not part of the fork.
    assert.equal(
      (yield* Effect.flip(guestShares.attachment(session, later.id))).reason,
      "unavailable",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("serves an image on the host only when an agent reply the guest sees shows it", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares } = yield* shareThread;
    const runId = yield* ownerRun;
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    const shot = `${directory}/my shot.png`;
    const fileUrl = `${directory}/file-url.png`;
    const page = `${directory}/page.png`;
    const fromUser = `${directory}/from-user.png`;
    const unnamed = `${directory}/unnamed.png`;
    const later = `${directory}/later.png`;
    for (const path of [shot, fileUrl, fromUser, unnamed, later]) {
      yield* fileSystem.writeFile(path, PNG);
    }
    yield* fileSystem.writeFileString(page, "<script>alert(1)</script>");
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0];
    const item = (
      id: string,
      ordinal: number,
      fields:
        | { readonly type: "assistant_message"; readonly text: string }
        | { readonly type: "user_message"; readonly text: string },
      target: { readonly threadId: ThreadId; readonly runId: RunId } = { threadId, runId },
    ) => ({
      id: EventId.make(`event:${id}`),
      type: "turn-item.updated" as const,
      threadId: target.threadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(id),
        threadId: target.threadId,
        runId: target.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        title: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        messageId: MessageId.make(id),
        ...(fields.type === "assistant_message"
          ? { ...fields, streaming: false }
          : {
              ...fields,
              createdBy: "user" as const,
              creationSource: "web" as const,
              inputIntent: "turn_start" as const,
              attachments: [],
            }),
      },
    });
    yield* eventSink.write({
      events: [
        item("item:agent-images", 1, {
          type: "assistant_message",
          text: `Done: ![Shot](<${shot}>) ![Other](file://${encodeURI(fileUrl)}) ![Page](${page})`,
        }),
        // A guest's sent message is a user message; it must not open files on the host.
        item("item:guest-image", 2, { type: "user_message", text: `![Mine](${fromUser})` }),
        {
          id: EventId.make("event:run-done"),
          type: "run.updated" as const,
          threadId,
          runId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: { ...run!, status: "completed" as const, completedAt: now },
        },
      ],
    });
    // The guest watches a fork, which shows these replies as inherited history.
    const forkId = ThreadId.make("thread:guest-share-fork");
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork"),
      sourceThreadId: threadId,
      targetThreadId: forkId,
      sourcePoint: { type: "run", runId },
      createdBy: "user",
      creationSource: "web",
    });
    const { url } = yield* guestShares.create({ threadId: forkId });
    const { token: session } = yield* guestShares.redeem({
      credential: url.slice(url.indexOf("#") + 1),
      name: "Sam",
    });

    // The guest's page opens, and its stream sends the replies the fork inherits.
    const sent = yield* Queue.unbounded<GuestStreamEvent>();
    yield* Stream.runForEach(yield* guestShares.stream(session), (event) =>
      Queue.offer(sent, event),
    ).pipe(Effect.forkScoped);
    const sentItem = Effect.fn(function* (id: string) {
      for (;;) {
        const event = yield* Queue.take(sent);
        if (
          event.type === "thread" &&
          event.item.kind === "event" &&
          event.item.event.type === "turn-item.updated" &&
          event.item.event.payload.id === id
        ) {
          return;
        }
      }
    });

    // The agent shows another screenshot live, then enough rows to push the first reply out of
    // the window, before the page asks for any image.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("fork-message"),
      threadId: forkId,
      messageId: MessageId.make("message:fork"),
      text: "One more",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const forkRun = (yield* orchestrator.getThreadRecords(forkId, ["runs"])).runs.at(-1)!;
    const inFork = { threadId: forkId, runId: forkRun.id };
    yield* eventSink.write({
      events: [
        item(
          "item:later-image",
          1,
          { type: "assistant_message", text: `![Later](${later})` },
          inFork,
        ),
        ...Array.from({ length: 600 }, (_, index) =>
          item(
            `item:filler-${index}`,
            index + 2,
            { type: "assistant_message", text: "Working." },
            inFork,
          ),
        ),
      ],
    });
    yield* sentItem("item:later-image");

    // The page still shows every reply it was sent, so each image loads.
    for (const path of [shot, fileUrl, later]) {
      assert.deepStrictEqual(yield* guestShares.media(session, path), {
        path,
        mimeType: "image/png",
      });
    }
    for (const path of [page, fromUser, unnamed, `${directory}/missing.png`]) {
      assert.equal((yield* Effect.flip(guestShares.media(session, path))).reason, "unavailable");
    }

    // A reply edited to drop its image stops allowing it.
    yield* eventSink.write({
      events: [
        {
          ...item("item:later-image", 1, { type: "assistant_message", text: "Gone." }, inFork),
          id: EventId.make("event:later-image-edited"),
        },
      ],
    });
    yield* sentItem("item:later-image");
    assert.equal((yield* Effect.flip(guestShares.media(session, later))).reason, "unavailable");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "still serves host images from completed assistant replies when opening a compact deduped stream",
  () =>
    Effect.gen(function* () {
      const { guestShares, session } = yield* joinedGuest;
      const runId = yield* ownerRun;
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const olderShot = `${directory}/older.png`;
      const shot = `${directory}/deduped.png`;
      yield* fileSystem.writeFile(olderShot, PNG);
      yield* fileSystem.writeFile(shot, PNG);

      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const replyId = MessageId.make("message:deduped-image");
      const replyText = `Here it is: ![Deduped](${shot})`;
      const base = {
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        title: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:older-image"),
            type: "turn-item.updated" as const,
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...base,
              id: TurnItemId.make("item:older-image"),
              ordinal: 1,
              type: "assistant_message" as const,
              messageId: MessageId.make("message:older-image"),
              text: `![Older](${olderShot})`,
              streaming: false,
            },
          },
          ...Array.from({ length: 12 }, (_, index) => ({
            id: EventId.make(`event:dedupe-turn-${index}`),
            type: "turn-item.updated" as const,
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...base,
              id: TurnItemId.make(`item:dedupe-turn-${index}`),
              ordinal: index + 2,
              type: "user_message" as const,
              messageId: MessageId.make(`message:dedupe-turn-${index}`),
              text: `Turn ${index}`,
              createdBy: "user" as const,
              creationSource: "web" as const,
              inputIntent: "turn_start" as const,
              attachments: [],
            },
          })),
          {
            id: EventId.make("event:deduped-image-message"),
            type: "message.updated" as const,
            threadId,
            runId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: replyId,
              threadId,
              runId,
              nodeId: null,
              role: "assistant" as const,
              text: replyText,
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
              createdBy: "agent" as const,
              creationSource: "provider" as const,
            },
          },
          {
            id: EventId.make("event:deduped-image-item"),
            type: "turn-item.updated" as const,
            threadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...base,
              id: TurnItemId.make("item:deduped-image"),
              ordinal: 14,
              type: "assistant_message" as const,
              messageId: replyId,
              text: replyText,
              streaming: false,
            },
          },
        ],
      });

      const [, opening] = Array.from(
        yield* Stream.runCollect(
          Stream.take(
            yield* guestShares.stream(session, {
              compactTurnItems: true,
              dedupeBodies: true,
              compactIds: true,
            }),
            2,
          ),
        ),
      );
      if (opening?.type !== "thread" || opening.item.kind !== "snapshot") {
        return assert.fail("Expected the thread snapshot second.");
      }
      assert.strictEqual(opening.item.turnItemsOmitLocalVisible, true);
      assert.strictEqual(opening.item.idTable, true);
      assert.strictEqual(opening.item.projection.turnItems.length, 0);
      assert.notInclude(
        opening.item.projection.visibleTurnItems.map((row) => row.sourceItemId),
        TurnItemId.make("item:older-image"),
      );
      const replyRow = opening.item.projection.visibleTurnItems.find(
        (row) => row.sourceItemId === "item:deduped-image",
      );
      if (replyRow?.item.type !== "assistant_message") {
        return assert.fail("Expected the completed assistant reply in the opening snapshot.");
      }
      assert.strictEqual(replyRow.item.text, "");
      assert.strictEqual(replyRow.item.textOmitted, true);

      assert.deepStrictEqual(yield* guestShares.media(session, shot), {
        path: shot,
        mimeType: "image/png",
      });
      assert.equal(
        (yield* Effect.flip(guestShares.media(session, olderShot))).reason,
        "unavailable",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

/** What the guest's page sends with every try of one draft. */
const SUBMISSION_ID = "6f0e8a52-6c0b-4a1e-9a55-0d6b1f6a2c11";

/** The shared thread's runs, and the messages of its guest. */
const sharedThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { thread, runs, messages } = yield* orchestrator.getThreadProjection(threadId);
  return {
    runs,
    guestMessages: messages.filter((message) => message.context?.guest !== undefined),
    statuses: (thread.guestShare?.messages ?? []).map(({ text, status }) => [text, status]),
  };
});

it.effect("a link without a level keeps approval", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinedGuest;
    yield* guestShares.submit(session, { shareId, text: "hi" }, []);
    const shared = yield* sharedThread;
    assert.deepEqual(shared.statuses, [["hi", "pending"]]);
    assert.lengthOf(shared.runs, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a stale dialog cannot change a new link", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, shareId } = yield* joinedGuest;
    const { share } = yield* guestShares.create({ threadId });
    const error = yield* Effect.flip(guestShares.setAccess({ threadId, shareId, access: "full" }));
    assert.equal(error.reason, "inactive");
    const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
    assert.deepEqual(thread.guestShare, share);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("full access runs a guest message at once", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest("full");
    yield* guestShares.submit(session, { shareId, text: "hi" }, []);
    const shared = yield* sharedThread;
    assert.deepEqual(shared.statuses, [["hi", "sent"]]);
    assert.deepEqual(
      shared.guestMessages.map((message) => message.text),
      ["Message from guest Sam:\n\nhi"],
    );
    assert.deepEqual(
      shared.runs.map((run) => run.status),
      ["starting"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("full access queues behind an active run", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest("full");
    yield* guestShares.submit(session, { shareId, text: "first" }, []);
    yield* guestShares.submit(session, { shareId, text: "second" }, []);
    const shared = yield* sharedThread;
    assert.deepEqual(shared.statuses, [
      ["first", "sent"],
      ["second", "sent"],
    ]);
    assert.deepEqual(
      shared.runs.map((run) => run.status),
      ["starting", "queued"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("full access sends guest files", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest("full");
    yield* guestShares.submit(session, { shareId, text: "" }, yield* uploadsOf([png("a.png")]));
    const { guestMessages, runs } = yield* sharedThread;
    const [file] = guestMessages[0]!.attachments;
    assert.equal(file?.name, "a.png");
    assert.equal(guestMessages[0]!.runId, runs[0]!.id);
    assert.isTrue(Exit.isSuccess(yield* Effect.exit(guestShares.attachment(session, file!.id))));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("records nothing when a full access guest's turn is refused", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest("full");
    const error = yield* Effect.flip(
      guestShares.submit(session, { shareId, text: "hi" }, yield* uploadsOf([png("a.png")])),
    );
    assert.equal(error.reason, "rejected");
    const shared = yield* sharedThread;
    assert.deepEqual(shared.statuses, []);
    assert.lengthOf(shared.runs, 0);
    assert.deepEqual(yield* storedFiles, []);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      makeLayerTest(
        undefined,
        makeLayerOrchestration({
          providerInstances: { [instanceId]: { driver: adapter.driver, enabled: false } },
        }),
      ),
    ),
  ),
);

it.effect.each(["approve", "full"] as const)("a repeated submission is one message: %s", (access) =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest(access);
    const submit = guestShares.submit(
      session,
      { shareId, text: "hi", submissionId: SUBMISSION_ID },
      yield* uploadsOf([png("a.png")]),
    );
    // The guest can press Send again while the server still works on the first request.
    yield* Effect.all([submit, submit], { concurrency: "unbounded" });
    yield* guestShares.setAccess({ threadId, shareId, access: "approve" });
    yield* submit;

    const { statuses, runs, guestMessages } = yield* sharedThread;
    assert.deepEqual(statuses, [["hi", access === "full" ? "sent" : "pending"]]);
    assert.lengthOf(runs, access === "full" ? 1 : 0);
    assert.lengthOf(guestMessages, access === "full" ? 1 : 0);
    assert.lengthOf(yield* storedFiles, 1);
    const [message] = yield* waitingMessages;
    const file = message!.attachments![0]!;
    assert.isTrue(Exit.isSuccess(yield* Effect.exit(guestShares.attachment(session, file.id))));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("a submission refused for too many waiting messages can be sent again", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, session, shareId } = yield* joinedGuest;
    for (const text of ["1", "2", "3"]) yield* guestShares.submit(session, { shareId, text }, []);
    const submit = guestShares.submit(
      session,
      { shareId, text: "4", submissionId: SUBMISSION_ID },
      [],
    );
    assert.equal((yield* Effect.flip(submit)).reason, "busy");
    yield* orchestrator.dispatch({
      type: "thread.guest-message.dismiss",
      commandId: CommandId.make("make-room"),
      threadId,
      guestMessageId: (yield* waitingMessages)[0]!.id,
    });
    yield* submit;
    assert.deepEqual((yield* sharedThread).statuses.at(-1), ["4", "pending"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a full access submission the provider refused can be sent again", () =>
  Effect.gen(function* () {
    const available = yield* Ref.make(true);
    const getCapabilities = () =>
      Effect.flatMap(Ref.get(available), (yes) =>
        yes
          ? Effect.succeed(CodexProviderCapabilities)
          : new ProviderAdapter.ProviderAdapterCapabilitiesError({
              driver: adapter.driver,
              cause: "unavailable",
            }),
      );
    yield* Effect.gen(function* () {
      const { guestShares, session, shareId } = yield* joinGuest("full");
      const submit = guestShares.submit(
        session,
        { shareId, text: "hi", submissionId: SUBMISSION_ID },
        [],
      );
      yield* Ref.set(available, false);
      assert.equal((yield* Effect.flip(submit)).reason, "rejected");
      assert.deepEqual((yield* sharedThread).statuses, []);
      yield* Ref.set(available, true);
      yield* submit;
      const shared = yield* sharedThread;
      assert.deepEqual(shared.statuses, [["hi", "sent"]]);
      assert.lengthOf(shared.runs, 1);
    }).pipe(Effect.provide(makeLayerTest(undefined, makeLayerOrchestration({}, getCapabilities))));
  }),
);

it.effect("a submission id means nothing to another link", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest("full");
    yield* guestShares.submit(session, { shareId, text: "a", submissionId: SUBMISSION_ID }, []);
    const { url } = yield* guestShares.create({ threadId });
    const next = yield* guestShares.redeem({ credential: url.split("#")[1]!, name: "Eve" });
    yield* guestShares.submit(
      next.token,
      { shareId: next.shareId, text: "b", submissionId: SUBMISSION_ID },
      [],
    );
    assert.deepEqual((yield* sharedThread).statuses, [["b", "pending"]]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("raising access leaves waiting messages waiting", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinedGuest;
    yield* guestShares.submit(session, { shareId, text: "before" }, []);
    yield* guestShares.setAccess({ threadId, shareId, access: "full" });
    assert.deepEqual((yield* sharedThread).statuses, [["before", "pending"]]);
    yield* guestShares.submit(session, { shareId, text: "after" }, []);
    const shared = yield* sharedThread;
    assert.deepEqual(shared.statuses, [
      ["before", "pending"],
      ["after", "sent"],
    ]);
    assert.lengthOf(shared.runs, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lowering access takes effect at once", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest("full");
    yield* guestShares.setAccess({ threadId, shareId, access: "approve" });
    yield* guestShares.submit(session, { shareId, text: "hi" }, []);
    const shared = yield* sharedThread;
    assert.deepEqual(shared.statuses, [["hi", "pending"]]);
    assert.lengthOf(shared.runs, 0);
    const busy = yield* busyThread(threadId);
    yield* refusesEveryAction(guestShares, session, shareId, busy, "not_allowed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("access is decided at dispatch", () =>
  Effect.gen(function* () {
    // Authorization reads the thread, then asks Connect for the host; this runs in between.
    const onHostCheck = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const hostname = Ref.getAndSet(onHostCheck, Effect.void).pipe(
      Effect.flatten,
      Effect.as("env.t3.test"),
    );
    yield* Effect.gen(function* () {
      const { guestShares, session, shareId } = yield* joinGuest("full");
      const lowerNext = Ref.set(
        onHostCheck,
        guestShares.setAccess({ threadId, shareId, access: "approve" }).pipe(Effect.orDie),
      );
      yield* lowerNext;
      yield* guestShares.submit(session, { shareId, text: "hi" }, []);
      const shared = yield* sharedThread;
      assert.deepEqual(shared.statuses, [["hi", "pending"]]);
      assert.lengthOf(shared.runs, 0);

      const busy = yield* busyThread(threadId);
      for (const action of guestActions(guestShares, session, shareId, busy)) {
        yield* guestShares.setAccess({ threadId, shareId, access: "full" });
        yield* lowerNext;
        assert.equal((yield* Effect.flip(action)).reason, "not_allowed");
      }
      yield* assertUntouched(busy);
    }).pipe(Effect.provide(makeLayerTest(hostname)));
  }),
);

/** The agent waits for an answer or an approval in a thread. */
const askIn = Effect.fn(function* (
  threadId: ThreadId,
  name: string,
  kind: OrchestrationV2RuntimeRequest["kind"],
  responseMode: "live" | "message" = "live",
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const requestId = RuntimeRequestId.make(`request:${name}`);
  const nodeId = NodeId.make(`node:${name}`);
  const providerSessionId = ProviderSessionId.make(`provider-session:${threadId}`);
  const base = { threadId, providerInstanceId: instanceId, occurredAt: now };
  const itemBase = {
    id: TurnItemId.make(`item:${name}`),
    threadId,
    runId: null,
    nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "waiting" as const,
    title: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    requestId,
  };
  yield* eventSink.write({
    events: [
      {
        ...base,
        id: EventId.make(`event:session:${name}`),
        type: "provider-session.attached",
        payload: {
          id: providerSessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/tmp/guest",
          model: "gpt-5.1-codex",
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      },
      {
        ...base,
        id: EventId.make(`event:request:${name}`),
        type: "runtime-request.updated",
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status: "pending",
          responseCapability:
            responseMode === "message" ? { type: "message" } : { type: "live", providerSessionId },
          createdAt: now,
          resolvedAt: null,
        },
      },
      {
        ...base,
        id: EventId.make(`event:item:${name}`),
        type: "turn-item.updated",
        payload:
          kind === "user_input"
            ? {
                ...itemBase,
                type: "user_input_request",
                questions: [
                  { id: "color", header: "Color", question: "Which color?", options: [] },
                ],
              }
            : { ...itemBase, type: "approval_request", requestKind: "command", prompt: "rm x" },
      },
    ],
  });
  return requestId;
});

const requestIn = Effect.fn(function* (threadId: ThreadId, requestId: RuntimeRequestId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { runtimeRequests } = yield* orchestrator.getThreadProjection(threadId);
  return runtimeRequests.find((request) => request.id === requestId)!;
});

const answer = (text: string) => ({ type: "answer" as const, answers: { color: text } });

it.effect("full access answers a question", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest("full");
    const requestId = yield* askIn(threadId, "color", "user_input");
    yield* guestShares.respond(session, { shareId, requestId, response: answer("Blue") });
    const request = yield* requestIn(threadId, requestId);
    assert.equal(request.status, "resolved");
    assert.deepEqual(request.answers, { color: "Blue" });
    // The recorded answer is the guest's, not the owner's.
    const [message] = (yield* sharedThread).guestMessages;
    assert.equal(message?.context?.guest?.name, "Sam");
    assert.equal(message?.text, "Message from guest Sam:\n\nWhich color?\nBlue");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("full access dismisses a question", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest("full");
    const requestId = yield* askIn(threadId, "color", "user_input", "message");
    yield* guestShares.respond(session, { shareId, requestId, response: { type: "dismiss" } });
    const request = yield* requestIn(threadId, requestId);
    assert.deepEqual([request.status, request.decision], ["resolved", "cancel"]);
    // Dismissing sends the agent nothing, as when the owner dismisses.
    assert.lengthOf((yield* sharedThread).runs, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("full access resolves approvals", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest("full");
    for (const decision of ["accept", "decline"] as const) {
      const requestId = yield* askIn(threadId, decision, "command");
      const response = { type: "decision" as const, decision };
      yield* guestShares.respond(session, { shareId, requestId, response });
      const request = yield* requestIn(threadId, requestId);
      assert.deepEqual([request.status, request.decision], ["resolved", decision]);
    }
    // A provider sign-in waits for the owner, whatever the level.
    const requestId = yield* askIn(threadId, "sign-in", "auth_refresh");
    const refused = yield* Effect.flip(
      guestShares.respond(session, {
        shareId,
        requestId,
        response: { type: "decision", decision: "accept" },
      }),
    );
    assert.equal(refused.reason, "prompt_closed");
  }).pipe(Effect.provide(layerTest)),
);

/** Posts to the guest routes with the guest's cookie, as the page does. */
const guestPost = Effect.fn(function* (session: string, shareId: GuestShareId) {
  const guestShares = yield* GuestShareService.GuestShareService;
  const { handler, dispose } = HttpRouter.toWebHandler(
    GuestHttp.layer.pipe(
      Layer.provideMerge(Layer.succeed(GuestShareService.GuestShareService, guestShares)),
      Layer.provideMerge(
        Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
      ),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  return (path: string, body: object) =>
    Effect.promise(() =>
      handler(
        new Request(
          `http://localhost${GUEST_ROUTE_PREFIX}/${path}?${GUEST_SHARE_PARAM}=${shareId}`,
          {
            method: "POST",
            headers: {
              cookie: `${guestSessionCookieName(shareId)}=${session}`,
              ...(body instanceof FormData ? {} : { "content-type": "application/json" }),
            },
            body: body instanceof FormData ? body : JSON.stringify({ shareId, ...body }),
          },
        ),
      ),
    );
});

it.live("the message route takes a submission id from form data, or none", () =>
  Effect.gen(function* () {
    const { session, shareId } = yield* joinGuest();
    const post = yield* guestPost(session, shareId);
    const submit = (text: string, submissionId?: string) => {
      const form = new FormData();
      form.append("shareId", shareId);
      form.append("text", text);
      if (submissionId !== undefined) form.append("submissionId", submissionId);
      return Effect.map(post("messages", form), (response) => response.status);
    };
    assert.equal(yield* submit("once", SUBMISSION_ID), 204);
    assert.equal(yield* submit("once", SUBMISSION_ID), 204);
    assert.equal(yield* submit("bad", "x".repeat(5_000)), 400);
    // A page loaded before ids existed sends none.
    assert.equal(yield* submit("old page"), 204);
    assert.equal(yield* submit("old page"), 204);
    assert.deepEqual((yield* sharedThread).statuses, [
      ["once", "pending"],
      ["old page", "pending"],
      ["old page", "pending"],
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

// Live: the web handler runs on the real clock, which must agree with the link's expiry.
it.live("guests cannot always allow", () =>
  Effect.gen(function* () {
    const { session, shareId } = yield* joinGuest("full");
    const post = yield* guestPost(session, shareId);
    const requestId = yield* askIn(threadId, "command", "command");
    const decide = (decision: string) =>
      post("respond", { requestId, response: { type: "decision", decision } });
    assert.equal((yield* decide("acceptAlways")).status, 400);
    assert.equal((yield* requestIn(threadId, requestId)).status, "pending");
    assert.equal((yield* decide("acceptForSession")).status, 204);
    assert.equal((yield* requestIn(threadId, requestId)).decision, "acceptForSession");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

/** A thread whose agent works, with a question and an approval open. */
const busyThread = Effect.fn(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`owner-message:${threadId}`),
    threadId,
    messageId: MessageId.make(`message:${threadId}`),
    text: "Build it",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "user",
    creationSource: "web",
  });
  const question = yield* askIn(threadId, `question:${threadId}`, "user_input", "message");
  const approval = yield* askIn(threadId, `approval:${threadId}`, "command");
  const { runs } = yield* orchestrator.getThreadProjection(threadId);
  return { threadId, question, approval, runId: runs[0]!.id };
});
type BusyThread = Effect.Success<ReturnType<typeof busyThread>>;

/** Every action of a full access guest on a busy thread. */
const guestActions = (
  guestShares: GuestShareService.GuestShareService["Service"],
  session: string,
  shareId: GuestShareId,
  { question, approval, runId }: BusyThread,
) => [
  guestShares.respond(session, { shareId, requestId: question, response: answer("Blue") }),
  guestShares.respond(session, {
    shareId,
    requestId: question,
    response: { type: "dismiss" },
  }),
  guestShares.respond(session, {
    shareId,
    requestId: approval,
    response: { type: "decision", decision: "accept" },
  }),
  guestShares.stop(session, { shareId, runId }),
];

/** The question and the approval still wait, and the run still goes on. */
const assertUntouched = Effect.fn(function* ({ threadId, question, approval, runId }: BusyThread) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  assert.equal((yield* requestIn(threadId, question)).status, "pending");
  assert.equal((yield* requestIn(threadId, approval)).status, "pending");
  const { runs } = yield* orchestrator.getThreadProjection(threadId);
  assert.equal(runs.find((run) => run.id === runId)?.status, "starting");
});

const refusesEveryAction = Effect.fn(function* (
  guestShares: GuestShareService.GuestShareService["Service"],
  session: string,
  shareId: GuestShareId,
  busy: BusyThread,
  reason: GuestShareService.GuestShareAccessError["reason"],
) {
  for (const action of guestActions(guestShares, session, shareId, busy)) {
    assert.equal((yield* Effect.flip(action)).reason, reason);
  }
  yield* assertUntouched(busy);
});

it.effect("approval links stay read-only for prompts", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinedGuest;
    const busy = yield* busyThread(threadId);
    yield* refusesEveryAction(guestShares, session, shareId, busy, "not_allowed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("guests act only on the shared thread", () =>
  Effect.gen(function* () {
    const { orchestrator, guestShares, session, shareId } = yield* joinGuest("full");
    const { runId } = yield* busyThread(threadId);
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate"),
      parentThreadId: threadId,
      parentRunId: runId,
      parentNodeId: runs[0]!.rootNodeId!,
      task: "Check the sources",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const { subagents } = yield* orchestrator.getThreadProjection(threadId);
    const child = subagents[0]!.childThreadId!;
    const other = ThreadId.make("thread:other");
    yield* shareThreadFor(other, "full");
    for (const elsewhere of [child, other]) {
      const busy = yield* busyThread(elsewhere);
      const reasons = yield* Effect.forEach(
        guestActions(guestShares, session, shareId, busy),
        (action) => Effect.map(Effect.flip(action), (error) => error.reason),
      );
      assert.deepEqual(reasons, ["prompt_closed", "prompt_closed", "prompt_closed", "run_ended"]);
      yield* assertUntouched(busy);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a guest answer is never a command", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest("full");
    for (const text of ["/logout", "/compact"]) {
      const requestId = yield* askIn(threadId, text, "user_input", "message");
      yield* guestShares.respond(session, { shareId, requestId, response: answer(text) });
      const message = (yield* sharedThread).guestMessages.at(-1);
      assert.equal(message?.text, `Message from guest Sam:\n\nWhich color?\n${text}`);
      assert.equal(message?.context?.guest?.name, "Sam");
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("full access stops a run", () =>
  Effect.gen(function* () {
    const { guestShares, session, shareId } = yield* joinGuest("full");
    const { runId } = yield* busyThread(threadId);
    yield* guestShares.submit(session, { shareId, text: "next" }, []);
    yield* guestShares.stop(session, { shareId, runId });
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      runs.map((run) => [run.status, run.queueHeld === true]),
      [
        ["interrupted", false],
        ["queued", true],
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["closed", "expired"] as const)("an ended link refuses every action: %s", (end) =>
  Effect.gen(function* () {
    // As above: runs after authorization reads the thread, before the action is dispatched.
    const onHostCheck = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const hostname = Ref.getAndSet(onHostCheck, Effect.void).pipe(
      Effect.flatten,
      Effect.as("env.t3.test"),
    );
    yield* Effect.gen(function* () {
      const { orchestrator, guestShares, session, shareId } = yield* joinGuest("full");
      const busy = yield* busyThread(threadId);
      const endLink =
        end === "expired"
          ? TestClock.adjust(GUEST_SHARE_TTL_MS)
          : orchestrator
              .dispatch({
                type: "thread.guest-share.close",
                commandId: CommandId.make("close"),
                threadId,
              })
              .pipe(Effect.orDie);
      const [first, ...rest] = guestActions(guestShares, session, shareId, busy);
      yield* Ref.set(onHostCheck, endLink);
      assert.equal((yield* Effect.flip(first!)).reason, "inactive");
      for (const action of rest) assert.equal((yield* Effect.flip(action)).reason, "inactive");
      yield* assertUntouched(busy);
    }).pipe(Effect.provide(makeLayerTest(hostname)));
  }),
);
