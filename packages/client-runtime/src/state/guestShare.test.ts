import { describe, expect, it } from "vite-plus/test";

import {
  canChooseGuestAccess,
  canShareWithGuest,
  guestAccessChange,
  offeredGuestAccessLevels,
} from "./guestShare.ts";

describe("canShareWithGuest", () => {
  it("requires permission and the beta, and respects the environment's Connect policy", () => {
    const enabled = { settings: { guestSharingEnabled: true } };
    expect(canShareWithGuest(true, enabled)).toBe(true);
    expect(canShareWithGuest(false, enabled)).toBe(false);
    expect(canShareWithGuest(true, undefined)).toBe(false);
    expect(canShareWithGuest(true, { settings: { guestSharingEnabled: false } })).toBe(false);
    expect(
      canShareWithGuest(true, {
        ...enabled,
        managedPolicy: {
          organization: "Example",
          lockedSettings: [],
          limits: { connect: false },
        },
      }),
    ).toBe(false);
    expect(
      canShareWithGuest(true, {
        ...enabled,
        managedPolicy: { organization: "Example", lockedSettings: [] },
      }),
    ).toBe(true);
  });
});

it("offers no access level on a server without the feature", () => {
  const environment = (capabilities: { readonly guestShareAccess?: boolean }) => ({
    environment: { capabilities },
  });
  expect(canChooseGuestAccess(environment({ guestShareAccess: true }))).toBe(true);
  expect(canChooseGuestAccess(environment({}))).toBe(false);
  expect(canChooseGuestAccess(undefined)).toBe(false);
});

it("asks the owner to confirm only when a live link gains access", () => {
  expect(guestAccessChange("approve", "full")).toBe("confirm");
  expect(guestAccessChange("full", "approve")).toBe("apply");
  expect(guestAccessChange("full", "full")).toBe("none");
});

it("offers full access only to an owner who may give it, who can always lower it", () => {
  const offered = (...input: Parameters<typeof offeredGuestAccessLevels>) =>
    offeredGuestAccessLevels(...input).map((level) => level.access);
  expect(offered("approve", true)).toEqual(["approve", "full"]);
  expect(offered("full", true)).toEqual(["approve", "full"]);
  expect(offered("full", false)).toEqual(["approve"]);
  expect(offered("approve", false)).toEqual([]);
});
