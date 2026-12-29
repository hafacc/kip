import { describe, expect, it, mock } from "bun:test";
import { fileURLToPath } from "node:url";
import { cancellationFor } from "../../functions/src/leaving";

const LEAVER = "leaver";
const OTHER = "other";
const TODAY = "2026-08-22";

function booking(fields: Record<string, unknown>): Record<string, unknown> {
  return { guestId: LEAVER, ownerId: OTHER, end: "2026-09-01", ...fields };
}

// The teardown is a trigger with a retry budget, so every one of these decisions
// is made again over an account it has already partly dismantled — and each write
// it makes fires `onBookingChanged`, which mails the other party.
describe("what leaving does to a booking", () => {
  // The guard the whole retry design rests on, and the only one nothing else
  // would catch: a second attempt that re-cancels tells a host their guest
  // cancelled twice, and there is no undoing a delivered email.
  it("leaves a booking it has already cancelled alone", () => {
    expect(
      cancellationFor(
        booking({ status: "CANCELLED", cancelledBy: LEAVER }),
        LEAVER,
        TODAY,
      ),
    ).toBeNull();
  });

  it("decides nothing a second time, whatever it decided first", () => {
    for (const status of ["REQUESTED", "CONFIRMED"]) {
      const first = cancellationFor(booking({ status }), LEAVER, TODAY);
      expect(first).not.toBeNull();
      const after = booking({ status: first?.status, ...first });
      expect(cancellationFor(after, LEAVER, TODAY)).toBeNull();
    }
  });

  it("leaves a stay that already happened as the record it is", () => {
    expect(
      cancellationFor(
        booking({ status: "CONFIRMED", end: "2026-08-21" }),
        LEAVER,
        TODAY,
      ),
    ).toBeNull();
  });

  // `end` is the checkout day, so a stay ending today has had every night;
  // cancelling it would tell the host a visit that happened was called off.
  it("leaves a stay ending today alone", () => {
    expect(
      cancellationFor(
        booking({ status: "CONFIRMED", end: TODAY }),
        LEAVER,
        TODAY,
      ),
    ).toBeNull();
  });

  it("still cancels a stay with a night left", () => {
    expect(
      cancellationFor(
        booking({ status: "CONFIRMED", end: "2026-08-23" }),
        LEAVER,
        TODAY,
      )?.cancelReason,
    ).toBe("STAY_CANCELLED");
  });

  it("gives the host their nights back, and only at someone else's place", () => {
    expect(
      cancellationFor(booking({ status: "CONFIRMED" }), LEAVER, TODAY),
    ).toEqual({
      status: "CANCELLED",
      cancelledBy: LEAVER,
      cancelReason: "STAY_CANCELLED",
      releasesSlot: true,
    });
    expect(
      cancellationFor(
        booking({ status: "CONFIRMED", guestId: OTHER, ownerId: LEAVER }),
        LEAVER,
        TODAY,
      )?.releasesSlot,
    ).toBe(false);
  });

  // The two sides of an unanswered ask reach the other party as different
  // sentences, and they are the easiest pair to get backwards.
  it("tells a withdrawn ask from a slot going away", () => {
    expect(
      cancellationFor(booking({ status: "REQUESTED" }), LEAVER, TODAY)
        ?.cancelReason,
    ).toBe("WITHDRAWN");
    expect(
      cancellationFor(
        booking({ status: "REQUESTED", guestId: OTHER, ownerId: LEAVER }),
        LEAVER,
        TODAY,
      )?.cancelReason,
    ).toBe("SLOT_CANCELLED");
  });

  it("leaves a booking with no dates on it alone", () => {
    expect(
      cancellationFor(booking({ status: "CONFIRMED", end: null }), LEAVER, TODAY),
    ).toBeNull();
  });
});

// The host answers between the teardown's query and its commit, which no
// emulator can be made to do on cue, so Firestore is stood in for.
describe("an ask confirmed while its guest is leaving", () => {
  it("is cancelled as the stay it became, and hands its dates back", async () => {
    const asked = booking({
      status: "REQUESTED",
      end: "2999-01-02",
      listingId: "place",
      windowId: "slot",
    });
    const stored = new Map<string, Record<string, unknown>>([
      ["bookings/stay", { ...asked, status: "CONFIRMED" }],
      ["listings/place/windows/slot", { status: "BOOKED", bookingId: "stay" }],
    ]);
    type Ref = { readonly path: string };
    const transaction = {
      get: async ({ path }: Ref) => ({ data: () => stored.get(path) }),
      update: ({ path }: Ref, change: Record<string, unknown>) => {
        stored.set(path, { ...stored.get(path), ...change });
      },
    };
    const firestore = {
      collection: () => ({
        where: (field: string) => ({
          get: async () => ({
            docs:
              field === "guestId" ? [{ id: "stay", data: () => asked }] : [],
          }),
        }),
      }),
      doc: (path: string): Ref => ({ path }),
      runTransaction: (run: (tx: typeof transaction) => Promise<void>) =>
        run(transaction),
      batch: () => ({ delete: () => undefined, commit: async () => undefined }),
    };
    // Resolved from the functions package, which has its own copy.
    const functions = fileURLToPath(
      new URL("../../functions/src", import.meta.url),
    );
    mock.module(Bun.resolveSync("firebase-admin/firestore", functions), () => ({
      getFirestore: () => firestore,
    }));
    const { cancelStays } = await import("../../functions/src/teardown");

    await cancelStays(LEAVER);

    expect(stored.get("bookings/stay")).toMatchObject({
      status: "CANCELLED",
      cancelledBy: LEAVER,
      cancelReason: "STAY_CANCELLED",
    });
    expect(stored.get("listings/place/windows/slot")).toEqual({
      status: "OPEN",
      bookingId: null,
    });
  });
});
