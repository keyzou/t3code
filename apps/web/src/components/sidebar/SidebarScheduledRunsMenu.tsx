import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ProjectFolderDot } from "@t3tools/client-runtime/state/thread-list";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg, useGT, useMessages } from "gt-react";
import { CalendarClockIcon, SettingsIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useNowMinute } from "../../hooks/useNowMinute";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemDetail,
  MenuItemLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";

const MAX_LISTED_RUNS = 12;

function needsAction(dot: ProjectFolderDot | null) {
  return dot === "attention" || dot === "failed";
}

const DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const DOT_LABEL = {
  attention: msg({ context: "scheduled task run status" })`Needs you`,
  failed: msg({ context: "scheduled task run status" })`Failed`,
  unread: msg({ context: "scheduled task run status" })`Done`,
  working: msg({ context: "scheduled task run status" })`Working`,
} as const;

/**
 * Lists the threads scheduled tasks launched while the sidebar hides them, so a run that
 * failed or finished still gets noticed. Needing-you runs sort first, then the most recent.
 */
export function SidebarScheduledRunsMenu(props: {
  threads: readonly EnvironmentThreadShell[];
  onOpenThread: (threadRef: ScopedThreadRef) => void;
  onOpenSettings: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const runs = props.threads.map((thread) => {
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
    );
    const visited = { ...thread, lastVisitedAt };
    return { thread: visited, dot: resolveSidebarFolderDot([visited]) };
  });
  const dot = resolveSidebarFolderDot(runs.map((run) => run.thread));
  // Only runs that need action jump the queue; unread ones must not push a live run off the list.
  const listed = runs
    .toSorted(
      (a, b) =>
        Number(needsAction(b.dot)) - Number(needsAction(a.dot)) ||
        b.thread.updatedAt.localeCompare(a.thread.updatedAt),
    )
    .slice(0, MAX_LISTED_RUNS);
  const nowMs = Date.parse(nowMinute);
  const label = dot ? `${gt`Scheduled task runs`} · ${m(DOT_LABEL[dot])}` : gt`Scheduled task runs`;
  return (
    <Menu>
      <MenuTrigger render={<SidebarHeaderIconButton label={label} />}>
        <CalendarClockIcon />
        {dot ? (
          <span
            aria-hidden
            data-testid="sidebar-scheduled-runs-dot"
            className={cn(
              "absolute right-1 top-1 size-1.5 rounded-full ring-2 ring-sidebar",
              DOT_CLASS_NAME[dot],
            )}
          />
        ) : null}
      </MenuTrigger>
      <MenuPopup align="end" className="max-w-80">
        <MenuGroup>
          <MenuGroupLabel>{gt`Scheduled task runs`}</MenuGroupLabel>
          {listed.map(({ thread, dot: runDot }) => (
            <MenuItem
              key={scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))}
              onClick={() => props.onOpenThread(scopeThreadRef(thread.environmentId, thread.id))}
            >
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  runDot ? DOT_CLASS_NAME[runDot] : "bg-transparent",
                )}
              >
                {runDot ? <span className="sr-only">{m(DOT_LABEL[runDot])}</span> : null}
              </span>
              <MenuItemLabel>{thread.title}</MenuItemLabel>
              <MenuItemDetail>{formatRelativeTimeLabel(thread.updatedAt, m, nowMs)}</MenuItemDetail>
            </MenuItem>
          ))}
        </MenuGroup>
        <MenuSeparator />
        <MenuItem onClick={props.onOpenSettings}>
          <SettingsIcon />
          <MenuItemLabel>{gt`Manage scheduled tasks`}</MenuItemLabel>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
