import { GuestMessageId, type GuestShareId } from "@t3tools/contracts/baseSchemas";
import type {
  GuestMessageAttribution,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import {
  GUEST_MESSAGE_MAX_LENGTH,
  GUEST_PENDING_ATTACHMENT_BYTES_LIMIT,
  GUEST_PENDING_MESSAGE_LIMIT,
  GUEST_RESOLVED_MESSAGE_LIMIT,
  guestShareAccess,
  type GuestPromptResponse,
  type ThreadGuestMessage,
  type ThreadGuestShare,
} from "@t3tools/contracts/guestShare";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export type GuestShareCommand = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type:
      | "thread.guest-share.open"
      | "thread.guest-share.access.set"
      | "thread.guest-share.redeem"
      | "thread.guest-share.close"
      | "thread.guest-message.submit"
      | "thread.guest-message.dismiss";
  }
>;

export type GuestMessageSubmitCommand = Extract<
  GuestShareCommand,
  { readonly type: "thread.guest-message.submit" }
>;

/** What a full access guest does to the agent's work besides sending messages. */
export type GuestActionCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "thread.guest-request.respond" | "thread.guest-run.stop" }
>;

/** Failures a guest may be told about. Any other dispatch failure reaches them as "rejected". */
export const GUEST_FAILURE = {
  inactive: "This guest link is no longer active.",
  used: "This guest link was already used.",
  busy: "Wait for the owner to answer your earlier messages.",
  filesBusy: "Wait for the owner to answer your earlier messages before you attach more files.",
  notAllowed: "This guest link does not let you do this.",
  promptClosed: "This prompt is no longer waiting for an answer.",
  runEnded: "This turn already ended.",
} as const;

const isExpired = (share: ThreadGuestShare, now: DateTime.Utc) =>
  DateTime.toEpochMillis(now) >= Date.parse(share.expiresAt);

/** The share a command names, while its link still works. */
const activeGuestShare = (
  thread: OrchestrationV2AppThread,
  shareId: GuestShareId,
  now: DateTime.Utc,
): Result.Result<ThreadGuestShare, string> => {
  const share = thread.guestShare ?? null;
  return thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    share === null ||
    share.id !== shareId ||
    isExpired(share, now)
    ? Result.fail(GUEST_FAILURE.inactive)
    : Result.succeed(share);
};

const pendingAttachments = (share: ThreadGuestShare | null) =>
  share?.messages.flatMap((message) =>
    message.status === "pending" ? (message.attachments ?? []) : [],
  ) ?? [];

/**
 * Stored files a share change leaves behind: those of waiting messages that were dismissed or
 * dropped with the share. A sent message keeps its files, which its thread message now holds.
 */
export function releasedGuestAttachmentIds(
  before: ThreadGuestShare | null,
  after: ThreadGuestShare | null,
): ReadonlyArray<string> {
  const kept = new Set(
    after !== null && after.id === before?.id
      ? after.messages.flatMap((message) =>
          message.status === "dismissed"
            ? []
            : (message.attachments ?? []).map((attachment) => attachment.id),
        )
      : [],
  );
  return pendingAttachments(before)
    .map((attachment) => attachment.id)
    .filter((id) => !kept.has(id));
}

/** Keeps every pending message and only the newest resolved ones. */
function trimResolved(
  messages: ReadonlyArray<ThreadGuestMessage>,
  resolvedBudget = GUEST_RESOLVED_MESSAGE_LIMIT,
): Array<ThreadGuestMessage> {
  const kept: Array<ThreadGuestMessage> = [];
  for (const message of messages.toReversed()) {
    if (message.status !== "pending") {
      if (resolvedBudget === 0) continue;
      resolvedBudget -= 1;
    }
    kept.push(message);
  }
  return kept.toReversed();
}

const withGuestMessage = (
  share: ThreadGuestShare,
  command: GuestMessageSubmitCommand,
  status: "pending" | "sent",
  now: DateTime.Utc,
): ThreadGuestShare => ({
  ...share,
  messages: trimResolved([
    ...share.messages,
    {
      id: command.guestMessageId,
      text: command.text,
      status,
      submittedAt: DateTime.formatIso(now),
      ...(command.attachments === undefined ? {} : { attachments: command.attachments }),
    },
  ]),
});

const resolveMessage = (
  share: ThreadGuestShare,
  guestMessageId: GuestMessageId,
  status: "sent" | "dismissed",
): Result.Result<ThreadGuestShare, string> => {
  const message = share.messages.find((candidate) => candidate.id === guestMessageId);
  if (message === undefined || message.status !== "pending") {
    return Result.fail(`Guest message ${guestMessageId} is not pending.`);
  }
  // Make room while the request is still pending. Trimming after the decision can drop an
  // older request from its own update, which the milestone service reads as a closed link.
  const messages = trimResolved(share.messages, GUEST_RESOLVED_MESSAGE_LIMIT - 1);
  return Result.succeed({
    ...share,
    messages: messages.map((candidate) =>
      candidate.id === guestMessageId ? { ...candidate, status } : candidate,
    ),
  });
};

/**
 * Applies a guest share command to the thread. The orchestrator runs commands one at a time, so
 * checking state here is what makes a link redeem once and a message send once.
 */
export function decideGuestShareCommand(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly command: GuestShareCommand;
  readonly now: DateTime.Utc;
}): Result.Result<OrchestrationV2AppThread, string> {
  const { thread, command, now } = input;
  const share = thread.guestShare ?? null;
  const withShare = (guestShare: ThreadGuestShare | null) =>
    Result.succeed({ ...thread, guestShare, updatedAt: now });

  switch (command.type) {
    case "thread.guest-share.open": {
      if (thread.archivedAt !== null) return Result.fail("Archived threads cannot be shared.");
      if (share?.messages.some((message) => message.status === "pending")) {
        return Result.fail("Answer or dismiss waiting guest messages before replacing this link.");
      }
      return withShare({
        id: command.shareId,
        host: command.host,
        createdAt: DateTime.formatIso(now),
        expiresAt: command.expiresAt,
        guestName: null,
        messages: [],
        ...(command.access === undefined ? {} : { access: command.access }),
      });
    }
    case "thread.guest-share.access.set": {
      const active = activeGuestShare(thread, command.shareId, now);
      return Result.isFailure(active)
        ? Result.fail(active.failure)
        : withShare({ ...active.success, access: command.access });
    }
    case "thread.guest-share.close":
      return share === null || (command.shareId !== undefined && command.shareId !== share.id)
        ? Result.succeed(thread)
        : withShare(null);
    case "thread.guest-share.redeem": {
      const active = activeGuestShare(thread, command.shareId, now);
      if (Result.isFailure(active)) return Result.fail(active.failure);
      if (active.success.guestName !== null) return Result.fail(GUEST_FAILURE.used);
      return withShare({ ...active.success, guestName: command.guestName });
    }
    case "thread.guest-message.submit": {
      const active = activeGuestShare(thread, command.shareId, now);
      if (Result.isFailure(active)) return Result.fail(active.failure);
      const share = active.success;
      if (share.guestName === null) return Result.fail(GUEST_FAILURE.inactive);
      if (
        share.messages.filter((message) => message.status === "pending").length >=
        GUEST_PENDING_MESSAGE_LIMIT
      ) {
        return Result.fail(GUEST_FAILURE.busy);
      }
      const attachments = command.attachments ?? [];
      const pendingBytes = [...pendingAttachments(share), ...attachments].reduce(
        (total, attachment) => total + attachment.sizeBytes,
        0,
      );
      if (attachments.length > 0 && pendingBytes > GUEST_PENDING_ATTACHMENT_BYTES_LIMIT) {
        return Result.fail(GUEST_FAILURE.filesBusy);
      }
      const guestShare = withGuestMessage(share, command, "pending", now);
      // A request needs the owner, so a settled thread comes back as a new message brings it.
      return thread.settledOverride === "settled"
        ? Result.succeed({
            ...thread,
            guestShare,
            settledOverride: null,
            settledAt: null,
            unsettledAt: now,
            updatedAt: now,
          })
        : withShare(guestShare);
    }
    case "thread.guest-message.dismiss": {
      if (share === null) return Result.fail("This thread has no guest link.");
      return Result.map(resolveMessage(share, command.guestMessageId, "dismissed"), (next) => ({
        ...thread,
        guestShare: next,
        updatedAt: now,
      }));
    }
  }
}

/**
 * `text` is what the agent receives: it names the guest so the agent does not mistake it for the
 * owner's words, and so a guest cannot start a slash command. `guest` lets clients show the
 * guest's own text with their name beside it.
 */
interface GuestMessageSend {
  readonly thread: OrchestrationV2AppThread;
  readonly text: string;
  readonly guest: GuestMessageAttribution;
}

/** Marks a waiting guest message sent by the owner. */
export function decideGuestMessageSend(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly guestMessageId: GuestMessageId;
  readonly now: DateTime.Utc;
}): Result.Result<GuestMessageSend, string> {
  const share = input.thread.guestShare ?? null;
  if (share === null) return Result.fail("This thread has no guest link.");
  const message = share.messages.find((candidate) => candidate.id === input.guestMessageId);
  const name = share.guestName ?? "Guest";
  const guestText = message?.text ?? "";
  return Result.map(resolveMessage(share, input.guestMessageId, "sent"), (next) => ({
    thread: { ...input.thread, guestShare: next, updatedAt: input.now },
    text: `Message from guest ${name}, sent by the owner:\n\n${guestText}`,
    guest: { guestMessageId: input.guestMessageId, name, text: guestText, shareId: share.id },
  }));
}

/** Whether the link a command names lets its guest act without the owner. */
export const hasFullGuestAccess = (
  thread: OrchestrationV2AppThread,
  shareId: GuestShareId,
): boolean => thread.guestShare?.id === shareId && guestShareAccess(thread.guestShare) === "full";

/** Records a full access guest's message as sent, without the owner and without waiting. */
export function decideDirectGuestMessage(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly command: GuestMessageSubmitCommand;
  readonly now: DateTime.Utc;
}): Result.Result<GuestMessageSend, string> {
  const { thread, command, now } = input;
  return Result.flatMap(activeGuestShare(thread, command.shareId, now), (share) => {
    const name = share.guestName;
    if (name === null) return Result.fail(GUEST_FAILURE.inactive);
    return Result.succeed({
      thread: {
        ...thread,
        guestShare: withGuestMessage(share, command, "sent", now),
        updatedAt: now,
      },
      text: `Message from guest ${name}:\n\n${command.text}`,
      guest: {
        guestMessageId: command.guestMessageId,
        name,
        text: command.text,
        shareId: share.id,
      },
    });
  });
}

/** The guest behind a command, while the link lets them act without the owner. */
export function decideFullAccessGuest(
  thread: OrchestrationV2AppThread,
  shareId: GuestShareId,
  now: DateTime.Utc,
): Result.Result<GuestActor, string> {
  return Result.flatMap(activeGuestShare(thread, shareId, now), (share) =>
    share.guestName === null
      ? Result.fail(GUEST_FAILURE.inactive)
      : guestShareAccess(share) !== "full"
        ? Result.fail(GUEST_FAILURE.notAllowed)
        : Result.succeed({ name: share.guestName, shareId }),
  );
}

export interface GuestActor {
  readonly name: string;
  readonly shareId: GuestShareId;
}

const isApprovalKind = Schema.is(ProviderRequestKind);

/** A guest answers questions and tool approvals. Any other request, such as a sign-in, is the owner's. */
export const guestMayRespond = (
  request: Pick<OrchestrationV2RuntimeRequest, "kind" | "status"> | undefined,
  response: GuestPromptResponse,
): boolean =>
  request?.status === "pending" &&
  (response.type === "decision" ? isApprovalKind(request.kind) : request.kind === "user_input");

export const isStoppableRun = (run: Pick<OrchestrationV2Run, "status">): boolean =>
  run.status === "preparing" || run.status === "starting" || run.status === "running";

/**
 * A guest's answer as the thread records it and as an agent that reads answers as messages gets
 * it: named like a guest message, so it is neither the owner's words nor a slash command.
 */
export const guestAnswer = (guest: GuestActor, requestId: string, replies: string) => ({
  text: `Message from guest ${guest.name}:\n\n${replies}`,
  context: {
    version: 1 as const,
    records: [],
    guest: {
      guestMessageId: GuestMessageId.make(`answer:${requestId}`),
      name: guest.name,
      text:
        replies.length > GUEST_MESSAGE_MAX_LENGTH
          ? `${replies.slice(0, GUEST_MESSAGE_MAX_LENGTH - 1)}…`
          : replies,
      shareId: guest.shareId,
    },
  } satisfies OrchestrationMessageContext,
});

/**
 * The owner cancelled a queued send, so the agent never got the message. It shows as dismissed,
 * which the guest can see, instead of sent with no reply ever coming. A share that changed since
 * the send is left alone.
 */
export function guestShareAfterCancelledSend(
  thread: OrchestrationV2AppThread,
  guest: Pick<GuestMessageAttribution, "guestMessageId" | "shareId">,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  const share = thread.guestShare ?? null;
  if (share === null || share.id !== guest.shareId) return thread;
  const message = share.messages.find((candidate) => candidate.id === guest.guestMessageId);
  if (message?.status !== "sent") return thread;
  return {
    ...thread,
    guestShare: {
      ...share,
      messages: share.messages.map((candidate) =>
        candidate.id === guest.guestMessageId ? { ...candidate, status: "dismissed" } : candidate,
      ),
    },
    updatedAt: now,
  };
}

/** Guest attribution comes only from a `GuestMessageSend`; a client cannot claim it. */
export function withoutGuestAttribution<
  C extends { readonly context?: OrchestrationMessageContext | undefined },
>(command: C): C {
  if (command.context?.guest === undefined) return command;
  const { guest: _guest, ...context } = command.context;
  return { ...command, context };
}
