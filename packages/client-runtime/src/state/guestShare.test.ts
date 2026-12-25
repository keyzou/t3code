import { describe, expect, it } from "vite-plus/test";

import { canChooseGuestAccess, canShareWithGuest } from "./guestShare.ts";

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
