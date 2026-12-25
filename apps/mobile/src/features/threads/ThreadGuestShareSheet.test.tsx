import { FULL_GUEST_ACCESS_WARNING } from "@t3tools/client-runtime/state/guest-share";
import { EnvironmentId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGuestShare } from "@t3tools/contracts/guestShare";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Slot, sharing, created, server } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  created: {
    share: undefined as ThreadGuestShare | null | undefined,
    updatedAt: "1970-01-01T00:00:00.000Z",
    command: vi.fn(),
  },
  server: { configs: { value: new Map<string, unknown>() }, canGiveFull: true },
  sharing: { messages: [] as Array<{ status: "pending" | "dismissed" }> },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: Slot,
  View: Slot,
  Share: {},
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: () => {} }),
  usePreventRemove: () => {},
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { value: unknown }, select?: (value: unknown) => unknown) =>
    select
      ? select(atom.value)
      : atom.value === "thread"
        ? { projection: { thread: { updatedAt: DateTime.makeUnsafe(created.updatedAt) } } }
        : atom.value,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    createGuestShare: {
      permissionAtom: (_: unknown, input?: { access: string }) => ({
        get value() {
          return input?.access !== "full" || server.canGiveFull;
        },
      }),
    },
  },
  environmentServerConfigsAtom: server.configs,
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    threadAtom: () => ({ value: "thread" }),
    statusAtom: () => ({ value: "ready" }),
    errorAtom: () => ({ value: null }),
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => created.command }));
vi.mock("./ThreadGuestShareBar", () => ({
  useThreadGuestShare: () =>
    created.share !== undefined
      ? created.share
      : {
          guestName: null,
          expiresAt: "1970-01-01T00:00:01.000Z",
          messages: sharing.messages,
        },
}));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Slot }));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: (props: { label: string; selected: boolean; onPress: () => void }) => (
    <button role="radio" aria-checked={props.selected} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/Notice", () => ({
  Notice: ({ message }: { message: string }) => message,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: () => true }));

import { ThreadGuestShareSheet } from "./ThreadGuestShareSheet";

it.each(["expired", "stopped", "redeemed"] as const)(
  "hides a created link after it is %s, while keeping it through projection catch-up",
  async (change) => {
    created.share = undefined;
    created.updatedAt = "1970-01-01T00:00:00.000Z";
    sharing.messages = [];
    const share: ThreadGuestShare = {
      id: GuestShareId.make("created"),
      host: "env.t3.test",
      createdAt: "1970-01-01T00:00:00.100Z",
      expiresAt: "1970-01-01T00:00:01.000Z",
      guestName: null,
      messages: [],
    };
    const url = "https://env.t3.test/guest#invite";
    created.command.mockResolvedValue({ _tag: "Success", value: { url, share } });
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const renderSheet = () =>
      root.render(
        <ThreadGuestShareSheet
          route={{
            params: {
              environmentId: EnvironmentId.make("test"),
              threadId: ThreadId.make("thread"),
            },
          }}
        />,
      );
    try {
      await act(renderSheet);
      await act(async () => container.querySelector("button")!.click());
      expect(container.textContent).toContain(url);
      created.share = share;
      created.updatedAt = share.createdAt;
      await act(renderSheet);
      expect(container.textContent).toContain(url);
      expect(container.textContent).toContain("Copy");
      if (change === "expired") {
        await act(() => vi.advanceTimersByTimeAsync(1000));
      } else {
        created.updatedAt = "1970-01-01T00:00:00.200Z";
        created.share =
          change === "redeemed"
            ? { ...share, guestName: "Sam" }
            : { ...share, id: GuestShareId.make("other") };
        if (change === "stopped") created.share = null;
        await act(renderSheet);
      }
      expect(container.textContent).not.toContain(url);
      expect(container.textContent).not.toContain("Copy");
      expect(container.textContent).not.toContain("Share");
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
      created.command.mockReset();
      created.share = undefined;
    }
  },
);

it("creates a link that waits for approval unless the owner picks full access", async () => {
  const threadId = ThreadId.make("thread");
  const environmentId = EnvironmentId.make("test");
  created.share = null;
  created.command.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  server.configs.value.set("test", { environment: { capabilities: { guestShareAccess: true } } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const press = (label: string) =>
    act(async () =>
      [...container.querySelectorAll("button")].find((it) => it.textContent === label)!.click(),
    );
  const renderSheet = () =>
    act(async () =>
      root.render(<ThreadGuestShareSheet route={{ params: { environmentId, threadId } }} />),
    );
  try {
    await renderSheet();
    expect(container.textContent).not.toContain("waits for you");
    expect(container.querySelector("[aria-checked=true]")?.textContent).toBe(
      "Approve each message",
    );
    await press("Create link");
    expect(created.command).toHaveBeenLastCalledWith({
      environmentId,
      input: { threadId, access: "approve" },
    });
    expect(container.textContent).not.toContain(FULL_GUEST_ACCESS_WARNING);
    await press("Full access");
    expect(container.textContent).toContain(FULL_GUEST_ACCESS_WARNING);
    await press("Create link");
    expect(created.command).toHaveBeenLastCalledWith({
      environmentId,
      input: { threadId, access: "full" },
    });
    // An owner who may not give full access is not offered it, even if they had picked it.
    server.canGiveFull = false;
    await renderSheet();
    expect(container.textContent).toContain("Each message they send waits for you.");
    expect(container.textContent).not.toContain("Full access");
    await press("Create link");
    expect(created.command).toHaveBeenLastCalledWith({ environmentId, input: { threadId } });
    server.canGiveFull = true;
    // An older server drops the level, so the link must not look like it has one.
    server.configs.value.set("test", { environment: { capabilities: {} } });
    await renderSheet();
    expect(container.textContent).toContain("Each message they send waits for you.");
    expect(container.textContent).not.toContain("Full access");
    await press("Create link");
    expect(created.command).toHaveBeenLastCalledWith({ environmentId, input: { threadId } });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    created.command.mockReset();
    created.share = undefined;
    server.configs.value.clear();
    server.canGiveFull = true;
  }
});
