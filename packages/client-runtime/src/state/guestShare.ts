import type { GuestShareAccess } from "@t3tools/contracts/guestShare";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import { msg, type Msg } from "gt-i18n";

/**
 * Whether an environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 * Guests arrive through T3 Connect, so a policy that turns Connect off hides sharing too.
 */
export function canShareWithGuest(
  permitted: boolean,
  config:
    | {
        readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled">;
        readonly managedPolicy?: ServerConfig["managedPolicy"];
      }
    | undefined,
) {
  return (
    permitted &&
    config?.settings.guestSharingEnabled === true &&
    managedCapabilityDenial(config.managedPolicy, "connect") === undefined
  );
}

/** Whether this server knows access levels. An older one has every guest message wait. */
export const canChooseGuestAccess = (
  config:
    | {
        readonly environment: {
          readonly capabilities: Pick<
            ServerConfig["environment"]["capabilities"],
            "guestShareAccess"
          >;
        };
      }
    | undefined,
) => config?.environment.capabilities.guestShareAccess === true;

/** The access levels in the order an owner picks from. */
export const GUEST_ACCESS_LEVELS: ReadonlyArray<{
  readonly access: GuestShareAccess;
  readonly label: string | Msg;
}> = [
  { access: "approve", label: msg("Approve each message") },
  { access: "full", label: msg("Full access") },
];

/**
 * The levels an owner may pick for a link at `current`; none when that leaves nothing to change.
 * `canGiveFull` is the command's permission for `access: "full"`: without it, full access is not
 * offered, and a live full access link can still be lowered. New links start at `approve`.
 */
export const offeredGuestAccessLevels = (current: GuestShareAccess, canGiveFull: boolean) => {
  const levels = GUEST_ACCESS_LEVELS.filter(({ access }) => access !== "full" || canGiveFull);
  return levels.some(({ access }) => access !== current) ? levels : [];
};

/** Shown whenever an owner picks full access, on a new link or a live one. */
export const FULL_GUEST_ACCESS_WARNING = msg(
  "The guest can have the agent run commands on this machine in this thread's permission mode, and can approve its prompts.",
);

/**
 * What picking a level on a live link does. Gaining full access shows the owner
 * `FULL_GUEST_ACCESS_WARNING` to confirm first; losing it applies at once.
 */
export const guestAccessChange = (
  current: GuestShareAccess,
  picked: GuestShareAccess,
): "none" | "confirm" | "apply" => {
  if (picked === current) return "none";
  return picked === "full" ? "confirm" : "apply";
};
