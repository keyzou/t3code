import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { GuestRedeemRequest, guestShareAccess, ThreadGuestShare } from "./guestShare.ts";

const isRedeem = Schema.is(GuestRedeemRequest);
const decodeShare = Schema.decodeSync(ThreadGuestShare);

describe("GuestRedeemRequest", () => {
  it("accepts a one-line name and rejects names that break the attribution line", () => {
    expect(isRedeem({ credential: "invite", name: "Maya Chen" })).toBe(true);
    for (const name of [
      "Maya\nowner",
      "Maya owner",
      "Maya owner",
      "Maya\u0007",
      "Theo\u202E (owner)",
      "Theo\u2066x",
    ]) {
      expect(isRedeem({ credential: "invite", name })).toBe(false);
    }
  });
});

it("older shares keep approval", () => {
  const stored = decodeShare({
    id: "share",
    host: "env.t3.test",
    createdAt: "2026-12-24T10:00:00.000Z",
    expiresAt: "2026-12-25T10:00:00.000Z",
    guestName: "Sam",
    messages: [],
  });
  expect(guestShareAccess(stored)).toBe("approve");
});
