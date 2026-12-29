import { readFileSync } from "node:fs";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe as bunDescribe,
  expect,
  it,
  mock,
} from "bun:test";
import {
  addDoc,
  collection,
  deleteDoc,
  writeBatch,
  doc,
  type Firestore,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from "firebase/firestore";

// Rules tests for the public-portal / friendship flow. Run via the Firestore
// emulator: `firebase emulators:exec --only firestore --project demo-kip-rules
// "cd web && bun test tests/rules.test.ts"` (see package.json `rules`). Without the
// emulator the whole file is skipped, so a plain `bun test` passes.

const emulated = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const describe = emulated ? bunDescribe : bunDescribe.skip;

let testEnv: RulesTestEnvironment;

const OWNER = "owner1";
const STRANGER = "stranger1";

function authed(uid: string): Firestore {
  return testEnv.authenticatedContext(uid).firestore() as unknown as Firestore;
}
// `authed` carries an EMPTY `identities` map, which is what an anonymous session
// looks like — so it is the right default for a participant who typed a name and
// nothing more, and the wrong one for anything gated on `hasCredential()`. The
// emulator does not derive identities from an `email` claim; only this does.
function credentialed(uid: string): Firestore {
  return testEnv
    .authenticatedContext(uid, {
      email_verified: true,
      firebase: { identities: { email: [`${uid}@example.com`] } },
    } as never)
    .firestore() as unknown as Firestore;
}
// What a scripted email+password signup gets: an identity, and an address nobody
// answered. Firebase verifies neither, and the web API key is public.
function unverified(uid: string): Firestore {
  return testEnv
    .authenticatedContext(uid, {
      email_verified: false,
      firebase: { identities: { email: [`${uid}@example.com`] } },
    } as never)
    .firestore() as unknown as Firestore;
}
// Whoever operates kip: a claim on the account, so it rides in the token rather
// than being looked up. Credentialed too, since a real operator signed in.
function operator(uid: string): Firestore {
  return testEnv
    .authenticatedContext(uid, {
      admin: true,
      email_verified: true,
      firebase: { identities: { email: [`${uid}@example.com`] } },
    } as never)
    .firestore() as unknown as Firestore;
}
// The other two doors prove themselves, so neither carries `email_verified`.
function phoned(uid: string): Firestore {
  return testEnv
    .authenticatedContext(uid, {
      firebase: { identities: { phone: ["+15555550123"] } },
    } as never)
    .firestore() as unknown as Firestore;
}
function anon(): Firestore {
  return testEnv.unauthenticatedContext().firestore() as unknown as Firestore;
}
async function seed(fill: (db: Firestore) => Promise<void>): Promise<void> {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await fill(ctx.firestore() as unknown as Firestore);
  });
}

// `claimUsername`, shape for shape: the registry entry and the profile naming it
// travel together, since the registry rule reads the profile after the commit.
function claimHandle(db: Firestore, uid: string, handle: string): Promise<void> {
  const batch = writeBatch(db);
  batch.set(doc(db, "usernames", handle), { uid });
  batch.set(
    doc(db, "users", uid),
    { username: handle, searchable: true },
    { merge: true },
  );
  return batch.commit();
}

// EVERY date here is relative to the run. A literal doesn't just age — it quietly
// changes what its test asserts, then fails one morning with nothing edited.
function isoIn(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// Room and dates are both read live, authorised by a grant.
const portal = {
  scope: "LISTING",
  ownerId: OWNER,
  ownerName: "Owner",
  ownerPhotoURL: null,
  listingId: "L1",
  createdAt: 0,
};

// The one scope that copies the room in, since a slot grant doesn't unlock it.
const slotPortal = {
  scope: "SLOT",
  ownerId: OWNER,
  ownerName: "Owner",
  ownerPhotoURL: null,
  listings: [
    {
      listingId: "L1",
      title: "Sunny room",
      type: "ROOM",
      description: "",
      locationLabel: "Brooklyn, NY",
      photos: [],
      windowIds: ["shared"],
    },
  ],
  createdAt: 0,
};

// Arrived through a share link. Asking to STAY is a booking, not one of these.
const request = {
  from: STRANGER,
  to: OWNER,
  fromName: "Stranger",
  fromUsername: "stranger_h",
  fromPhotoURL: null,
  toUsername: "",
  portalId: "p1",
  createdAt: 0,
};

if (emulated) {
  beforeAll(async () => {
    testEnv = await initializeTestEnvironment({
      projectId: "demo-kip-rules",
      firestore: {
        rules: readFileSync("../firebase/firestore.rules", "utf8"),
        host: "127.0.0.1",
        port: 8080,
      },
    });
  });

  afterAll(async () => {
    await testEnv.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
  });
}

describe("portals", () => {
  it("owner can create their own portal", async () => {
    await seed((db) => setDoc(doc(db, "users", OWNER), { displayName: "Owner" }));
    await assertSucceeds(setDoc(doc(authed(OWNER), "portals", "p1"), portal));
  });

  it("cannot create a portal that names someone else as owner", async () => {
    await assertFails(setDoc(doc(authed("attacker"), "portals", "p2"), portal));
  });

  it("anyone can read a portal by id, even signed out", async () => {
    await seed((db) => setDoc(doc(db, "portals", "p1"), portal));
    await assertSucceeds(getDoc(doc(anon(), "portals", "p1")));
  });

  it("cannot enumerate the portals collection", async () => {
    await seed((db) => setDoc(doc(db, "portals", "p1"), portal));
    await assertFails(getDocs(collection(authed(STRANGER), "portals")));
  });

  it("only the owner can revoke", async () => {
    await seed((db) => setDoc(doc(db, "portals", "p1"), portal));
    await assertFails(deleteDoc(doc(authed("attacker"), "portals", "p1")));
    await assertSucceeds(deleteDoc(doc(authed(OWNER), "portals", "p1")));
  });
});

// A grant is checked against whichever token the document CURRENTLY sits under,
// which is what makes revoke and regenerate instant. Separately: each distinct
// friend in a query costs one lookup against Firestore's cap of 20, which is
// what sets BROWSE_CHUNK.
describe("browse query vs the rules lookup budget", () => {
  const ME = "browser1";

  async function seedFriendsWithPlaces(
    ownerCount: number,
    placeCount: number,
  ): Promise<string[]> {
    const uids = Array.from({ length: ownerCount }, (_, index) => `f${index}`);
    await seed(async (db) => {
      for (const uid of uids) {
        await setDoc(doc(db, "users", uid, "friends", ME), {
          displayName: "Me",
        });
      }
      for (let index = 0; index < placeCount; index++) {
        await setDoc(doc(db, "listings", `BL${index}`), {
          ownerId: uids[index % ownerCount],
          title: `Place ${index}`,
          publicPortalId: null,
        });
      }
    });
    return uids;
  }

  function browse(uids: string[]) {
    return getDocs(
      query(collection(authed(ME), "listings"), where("ownerId", "in", uids)),
    );
  }

  // A tripwire: add a lookup at or before the friend check and this fails.
  it("a chunk of 20 friends is exactly within budget", async () => {
    const uids = await seedFriendsWithPlaces(20, 20);
    await assertSucceeds(browse(uids));
  });

  it("many places across few friends is fine — repeat lookups are free", async () => {
    const uids = await seedFriendsWithPlaces(3, 30);
    await assertSucceeds(browse(uids));
  });

  it("25 distinct friends in one query exceeds the budget", async () => {
    const uids = await seedFriendsWithPlaces(25, 25);
    await assertFails(browse(uids));
  });
});

describe("portal grants (live dates)", () => {
  const VISITOR = "visitor1";
  const openWindow = {
    start: isoIn(10),
    end: isoIn(14),
    status: "OPEN",
    autoAccept: false,
    details: "",
    publicPortalId: null,
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "portals", "p1"), portal);
      await setDoc(doc(db, "listings", "L1"), {
        ownerId: OWNER,
        title: "Sunny room",
        publicPortalId: "p1",
      });
      await setDoc(doc(db, "listings", "L1", "windows", "w1"), openWindow);
    });
  });

  it("claiming a grant requires naming a link that exists", async () => {
    await assertSucceeds(
      setDoc(doc(authed(VISITOR), "portals", "p1", "grants", VISITOR), {
        expires: new Date(),
      }),
    );
    await assertFails(
      setDoc(doc(authed(VISITOR), "portals", "nope", "grants", VISITOR), {
        expires: new Date(),
      }),
    );
  });

  it("cannot claim a grant in someone else's name", async () => {
    await assertFails(
      setDoc(doc(authed(VISITOR), "portals", "p1", "grants", "someone-else"), {
        expires: new Date(),
      }),
    );
  });

  it("a grant unlocks the live dates behind that link", async () => {
    await assertFails(
      getDoc(doc(authed(VISITOR), "listings", "L1", "windows", "w1")),
    );
    await seed((db) =>
      setDoc(doc(db, "portals", "p1", "grants", VISITOR), {
        expires: new Date(),
      }),
    );
    await assertSucceeds(
      getDoc(doc(authed(VISITOR), "listings", "L1", "windows", "w1")),
    );
  });

  it("regenerating the link kills the old grant instantly", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "portals", "p1", "grants", VISITOR), {
        expires: new Date(),
      });
      // Owner regenerates: the place now points at a fresh token.
      await setDoc(doc(db, "portals", "p2"), portal);
      await setDoc(
        doc(db, "listings", "L1"),
        { publicPortalId: "p2" },
        { merge: true },
      );
    });
    await assertFails(
      getDoc(doc(authed(VISITOR), "listings", "L1", "windows", "w1")),
    );
  });

  it("revoking the link kills the grant too", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "portals", "p1", "grants", VISITOR), {
        expires: new Date(),
      });
      await setDoc(
        doc(db, "listings", "L1"),
        { publicPortalId: null },
        { merge: true },
      );
    });
    await assertFails(
      getDoc(doc(authed(VISITOR), "listings", "L1", "windows", "w1")),
    );
  });

  // Holding one range must not reveal the rest of the host's calendar.
  it("a date-range link exposes only its own dates", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "portals", "slot1"), slotPortal);
      await setDoc(doc(db, "portals", "slot1", "grants", VISITOR), {
        expires: new Date(),
      });
      await setDoc(doc(db, "listings", "L1", "windows", "shared"), {
        ...openWindow,
        publicPortalId: "slot1",
      });
      await setDoc(
        doc(db, "listings", "L1"),
        { publicPortalId: null },
        { merge: true },
      );
    });
    await assertSucceeds(
      getDoc(doc(authed(VISITOR), "listings", "L1", "windows", "shared")),
    );
    await assertFails(
      getDoc(doc(authed(VISITOR), "listings", "L1", "windows", "w1")),
    );
  });

  it("a room-link grant unlocks the room itself, read live", async () => {
    await assertFails(getDoc(doc(authed(VISITOR), "listings", "L1")));
    await seed((db) =>
      setDoc(doc(db, "portals", "p1", "grants", VISITOR), {
        expires: new Date(),
      }),
    );
    await assertSucceeds(getDoc(doc(authed(VISITOR), "listings", "L1")));
  });

  // Sharing dates is a narrower promise than sharing the room.
  it("a slot-link grant does NOT unlock the room", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "portals", "slot1"), slotPortal);
      await setDoc(doc(db, "portals", "slot1", "grants", VISITOR), {
        expires: new Date(),
      });
      await setDoc(doc(db, "listings", "L1", "windows", "shared"), {
        ...openWindow,
        publicPortalId: "slot1",
      });
      await setDoc(
        doc(db, "listings", "L1"),
        { publicPortalId: null },
        { merge: true },
      );
    });
    await assertSucceeds(
      getDoc(doc(authed(VISITOR), "listings", "L1", "windows", "shared")),
    );
    await assertFails(getDoc(doc(authed(VISITOR), "listings", "L1")));
  });

  // Names no rooms, so one added after the link was shared just shows up.
  it("a profile-link grant unlocks every room, queried live", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "portals", "prof1"), {
        scope: "USER",
        ownerId: OWNER,
        ownerName: "Owner",
        ownerPhotoURL: null,
        createdAt: 0,
      });
      await setDoc(doc(db, "portals", "prof1", "grants", VISITOR), {
        expires: new Date(),
      });
      await setDoc(doc(db, "users", OWNER, "settings", "prefs"), {
        profilePortalId: "prof1",
      });
      await setDoc(doc(db, "listings", "L2"), {
        ownerId: OWNER,
        title: "Added later",
        publicPortalId: null,
      });
    });
    await assertSucceeds(getDoc(doc(authed(VISITOR), "listings", "L2")));
  });

  // A grant lapses long before a stay does, so holding the slot has to be enough.
  it("the guest holding a slot can read it without any grant", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "bookings", "bkv"), {
        listingId: "L1",
        ownerId: OWNER,
        guestId: VISITOR,
        windowId: "w1",
        start: isoIn(10),
        end: isoIn(14),
        status: "CONFIRMED",
        createdAt: 0,
      });
      await setDoc(
        doc(db, "listings", "L1", "windows", "w1"),
        { status: "BOOKED", bookingId: "bkv" },
        { merge: true },
      );
    });
    await assertSucceeds(
      getDoc(doc(authed(VISITOR), "listings", "L1", "windows", "w1")),
    );
    await assertFails(
      getDoc(doc(authed("nobody"), "listings", "L1", "windows", "w1")),
    );
  });

  // How the portal page learns which slots the visitor already holds. It asks
  // ONCE for the whole page, on `guestId` alone and before any grant exists —
  // both of which only work because that is the first clause of the booking read
  // rule. Adding a lookup ahead of it would put this back behind the grant.
  it("a visitor can query their own stays with no grant at all", async () => {
    await seed((db) =>
      setDoc(doc(db, "bookings", "bkv"), {
        listingId: "L1",
        ownerId: OWNER,
        guestId: VISITOR,
        windowId: "w1",
        start: isoIn(10),
        end: isoIn(14),
        status: "CONFIRMED",
        createdAt: 0,
      }),
    );
    const mine = (db: Firestore) =>
      query(collection(db, "bookings"), where("guestId", "==", VISITOR));
    await assertSucceeds(getDocs(mine(authed(VISITOR))));
    await assertFails(getDocs(mine(authed("freeloader"))));
  });

  it("a grant cannot be forged for someone else to use", async () => {
    await seed((db) =>
      setDoc(doc(db, "portals", "p1", "grants", VISITOR), {
        expires: new Date(),
      }),
    );
    await assertFails(
      getDoc(doc(authed("freeloader"), "listings", "L1", "windows", "w1")),
    );
  });

  it("grants are not enumerable", async () => {
    await assertFails(
      getDocs(collection(authed(VISITOR), "portals", "p1", "grants")),
    );
  });
});

describe("connectRequests (share-link route)", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "portals", "p1"), portal);
      // The sender's claimed name/handle must match their real profile.
      await setDoc(doc(db, "users", STRANGER), {
        displayName: "Stranger",
        username: "stranger_h",
      });
    });
  });

  it("a stranger can request through a valid portal", async () => {
    await assertSucceeds(
      setDoc(doc(authed(STRANGER), "connectRequests", `${STRANGER}_${OWNER}`), request),
    );
  });

  it("forgery blocked: no link resolves to the claimed recipient", async () => {
    await assertFails(
      setDoc(doc(authed(STRANGER), "connectRequests", `${STRANGER}_victim`), {
        ...request,
        portalId: "does-not-exist",
        to: "victim",
      }),
    );
  });

  it("forgery blocked: link exists but belongs to someone else", async () => {
    await assertFails(
      setDoc(doc(authed(STRANGER), "connectRequests", `${STRANGER}_victim`), {
        ...request,
        portalId: "p1", // owned by OWNER, not "victim"
        to: "victim",
      }),
    );
  });

  it("the doc id must be ${from}_${to}", async () => {
    await assertFails(
      setDoc(doc(authed(STRANGER), "connectRequests", "mismatched-id"), request),
    );
  });

  it("only the two parties can read a request", async () => {
    await seed((db) =>
      setDoc(doc(db, "connectRequests", `${STRANGER}_${OWNER}`), request),
    );
    await assertSucceeds(
      getDoc(doc(authed(OWNER), "connectRequests", `${STRANGER}_${OWNER}`)),
    );
    await assertFails(
      getDoc(doc(authed("rando"), "connectRequests", `${STRANGER}_${OWNER}`)),
    );
  });
});

describe("accept (friend edge)", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "portals", "p1"), portal);
      await setDoc(
        doc(db, "connectRequests", `${STRANGER}_${OWNER}`),
        request,
      );
    });
  });

  it("a connect request authorizes the sender's friend edge", async () => {
    await seed((db) =>
      setDoc(doc(db, "users", OWNER), {
        displayName: "Owner",
        username: "owner_h",
      }),
    );
    const db = authed(OWNER);
    const batch = writeBatch(db);
    batch.set(doc(db, "users", STRANGER, "friends", OWNER), {
      displayName: "Owner",
      username: "owner_h",
      photoURL: null,
      since: 0,
    });
    batch.delete(doc(db, "connectRequests", `${STRANGER}_${OWNER}`));
    await assertSucceeds(batch.commit());
  });

  // A request left standing would let the accepter back in after an unfriend.
  it("accepting spends the request", async () => {
    await seed((db) =>
      setDoc(doc(db, "users", OWNER), {
        displayName: "Owner",
        username: "owner_h",
      }),
    );
    await assertFails(
      setDoc(doc(authed(OWNER), "users", STRANGER, "friends", OWNER), {
        displayName: "Owner",
        username: "owner_h",
        photoURL: null,
        since: 0,
      }),
    );
  });

  // This edge describes the ACCEPTER and outlives the request, in a list nobody
  // has reason to re-check.
  it("an accepter cannot install themselves under a false identity", async () => {
    await seed((db) =>
      setDoc(doc(db, "users", OWNER), {
        displayName: "Owner",
        username: "owner_h",
      }),
    );
    await assertFails(
      setDoc(doc(authed(OWNER), "users", STRANGER, "friends", OWNER), {
        displayName: "kip Support",
        username: "owner_h",
        photoURL: null,
        since: 0,
      }),
    );
    await assertFails(
      setDoc(doc(authed(OWNER), "users", STRANGER, "friends", OWNER), {
        displayName: "Owner",
        username: "someone_elses_handle",
        photoURL: null,
        since: 0,
      }),
    );
  });

  it("cannot write into someone's friends list without a request", async () => {
    await assertFails(
      setDoc(doc(authed(OWNER), "users", "stranger2", "friends", OWNER), {
        displayName: "Owner",
        photoURL: null,
        since: 0,
      }),
    );
  });
});

// One thing whoever asks; only the authorisation differs, and a link-holder can
// never skip approval however the slot is configured.
describe("bookings via a share link", () => {
  const VISITOR = "visitor2";
  const stay = {
    listingId: "L1",
    ownerId: OWNER,
    guestId: VISITOR,
    windowId: "w1",
    start: isoIn(10),
    end: isoIn(14),
    status: "REQUESTED",
    createdAt: serverTimestamp(),
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "portals", "p1"), portal);
      await setDoc(doc(db, "users", VISITOR), { displayName: "Visitor" });
      await setDoc(doc(db, "users", OWNER), { displayName: "Owner" });
      await setDoc(doc(db, "listings", "L1"), {
        ownerId: OWNER,
        title: "Sunny room",
        publicPortalId: "p1",
      });
      await setDoc(doc(db, "listings", "L1", "windows", "w1"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "OPEN",
        autoAccept: true,
        details: "",
        publicPortalId: null,
      });
    });
  });

  it("without a grant, a visitor cannot ask to stay", async () => {
    await assertFails(
      setDoc(doc(authed(VISITOR), "bookings", "bv1"), stay),
    );
  });

  it("cannot lodge a booking pre-stamped as cancelled", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", VISITOR), { displayName: "Visitor" });
      await setDoc(doc(db, "users", OWNER), { displayName: "Owner" });
      await setDoc(doc(db, "portals", "p1", "grants", VISITOR), {
        expires: new Date(),
      });
    });
    await assertFails(
      setDoc(doc(authed(VISITOR), "bookings", "bv7"), {
        ...stay,
        cancelledBy: OWNER,
        cancelReason: "DECLINED",
      }),
    );
  });

  it("with a grant, a visitor can ask to stay", async () => {
    await seed((db) =>
      setDoc(doc(db, "portals", "p1", "grants", VISITOR), {
        expires: new Date(),
      }),
    );
    await assertSucceeds(
      setDoc(doc(authed(VISITOR), "bookings", "bv2"), stay),
    );
  });

  // A friend could self-confirm this slot; a link-holder cannot.
  it("a share-link visitor can never skip approval, even on an instant slot", async () => {
    await seed((db) =>
      setDoc(doc(db, "portals", "p1", "grants", VISITOR), {
        expires: new Date(),
      }),
    );
    await assertFails(
      setDoc(doc(authed(VISITOR), "bookings", "bv3"), {
        ...stay,
        status: "CONFIRMED",
      }),
    );
  });

  it("the dates must match the slot being asked for", async () => {
    await seed((db) =>
      setDoc(doc(db, "portals", "p1", "grants", VISITOR), {
        expires: new Date(),
      }),
    );
    await assertFails(
      setDoc(doc(authed(VISITOR), "bookings", "bv4"), {
        ...stay,
        start: isoIn(10),
        end: isoIn(30),
      }),
    );
  });

  // The slot sits OPEN in between, so the host may still have moved it.
  it("confirming is refused once the slot's dates have moved", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "bookings", "bv5"), stay);
      await setDoc(
        doc(db, "listings", "L1", "windows", "w1"),
        { start: isoIn(15), end: isoIn(19) },
        { merge: true },
      );
    });
    await assertFails(
      updateDoc(doc(authed(OWNER), "bookings", "bv5"), {
        status: "CONFIRMED",
      }),
    );
  });
});

describe("users + usernames (get-not-query privacy)", () => {
  // Holding a uid is deliberately not sufficient, so an ex-friend who kept one
  // still can't read a profile that has since gone private.
  it("can GET your own profile", async () => {
    await seed((db) => setDoc(doc(db, "users", "u1"), { displayName: "U" }));
    await assertSucceeds(getDoc(doc(authed("u1"), "users", "u1")));
  });

  it("can GET a searchable profile by id", async () => {
    await seed((db) =>
      setDoc(doc(db, "users", "u1"), {
        displayName: "U",
        username: "u_one",
        searchable: true,
      }),
    );
    await assertSucceeds(getDoc(doc(authed("someone"), "users", "u1")));
  });

  it("cannot GET a private profile, even knowing the uid", async () => {
    await seed((db) =>
      setDoc(doc(db, "users", "u1"), { displayName: "U", username: "u_one" }),
    );
    await assertFails(getDoc(doc(authed("someone"), "users", "u1")));
  });

  it("a friend can GET a private profile", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", "u1"), { displayName: "U" });
      await setDoc(doc(db, "users", "u1", "friends", "buddy"), {
        displayName: "Buddy",
      });
    });
    await assertSucceeds(getDoc(doc(authed("buddy"), "users", "u1")));
  });

  it("cannot enumerate the users collection", async () => {
    await assertFails(getDocs(collection(authed("someone"), "users")));
  });

  // Searchable opens the profile doc and nothing else.
  it("searchable exposes the profile and nothing else", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", "u1"), {
        displayName: "U",
        username: "u_one",
        searchable: true,
      });
      await setDoc(doc(db, "users", "u1", "settings", "prefs"), {
        shareStaysWithFriends: true,
      });
      await setDoc(doc(db, "users", "u1", "friends", "pal"), {
        displayName: "Pal",
      });
      await setDoc(doc(db, "listings", "L9"), { ownerId: "u1", title: "Room" });
      await setDoc(doc(db, "listings", "L9", "windows", "w9"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "OPEN",
      });
      await setDoc(doc(db, "bookings", "b9"), {
        listingId: "L9",
        ownerId: "u1",
        guestId: "pal",
        status: "CONFIRMED",
      });
    });

    const stranger = authed("stranger9");
    await assertSucceeds(getDoc(doc(stranger, "users", "u1")));
    await assertFails(getDoc(doc(stranger, "users", "u1", "settings", "prefs")));
    await assertFails(getDoc(doc(stranger, "users", "u1", "friends", "pal")));
    await assertFails(getDoc(doc(stranger, "listings", "L9")));
    await assertFails(getDoc(doc(stranger, "listings", "L9", "windows", "w9")));
    await assertFails(getDoc(doc(stranger, "bookings", "b9")));
  });

  it("can resolve a username to a uid by exact handle", async () => {
    await seed((db) => setDoc(doc(db, "usernames", "maya"), { uid: "u1" }));
    await assertSucceeds(getDoc(doc(authed("someone"), "usernames", "maya")));
  });

  it("cannot enumerate the username registry", async () => {
    await assertFails(getDocs(collection(authed("someone"), "usernames")));
  });

  it("can claim an unclaimed handle mapping to your own uid", async () => {
    await assertSucceeds(claimHandle(credentialed("u1"), "u1", "freehandle"));
  });

  // A handle is permanent, so it needs an account someone can sign back into.
  // The check reads `identities` — what the ACCOUNT holds — not
  // `sign_in_provider`, which records how the session started and would refuse
  // an asker who attached an email from the browser their email opened in.
  it("a participant with no credential cannot claim one", async () => {
    await assertFails(claimHandle(authed("u1"), "u1", "freehandle"));
  });

  // A handle is permanent and never released, so an address nobody proved could
  // park good names for good — and kip's UI not offering passwords is no
  // protection, since the web API key is public.
  it("an unverified address cannot claim one", async () => {
    await assertFails(claimHandle(unverified("u1"), "u1", "freehandle"));
  });

  it("a phone, which proves itself, can", async () => {
    await assertSucceeds(claimHandle(phoned("u1"), "u1", "freehandle"));
  });

  it("cannot claim a handle mapping to someone else's uid", async () => {
    await assertFails(
      setDoc(doc(authed("u1"), "usernames", "freehandle"), {
        uid: "someone-else",
      }),
    );
  });

  it("cannot claim a handle carrying extra fields", async () => {
    await assertFails(
      setDoc(doc(authed("u1"), "usernames", "freehandle"), {
        uid: "u1",
        listings: [],
      }),
    );
  });

  it("cannot steal a handle someone else already holds", async () => {
    // A set() on an existing doc takes the update path, which is owner-only —
    // that is what makes a collision fail before the profile write.
    await seed((db) => setDoc(doc(db, "usernames", "taken"), { uid: "owner" }));
    await assertFails(
      setDoc(doc(authed("attacker"), "usernames", "taken"), {
        uid: "attacker",
      }),
    );
  });

  it("owner can idempotently re-write their own handle (retry)", async () => {
    await seed((db) => setDoc(doc(db, "usernames", "mine"), { uid: "u1" }));
    await assertSucceeds(
      setDoc(doc(authed("u1"), "usernames", "mine"), { uid: "u1" }),
    );
  });

  // Loops the whole denylist, so dropping one from the rule fails here rather
  // than silently un-reserving it.
  const RESERVED = [
    "admin",
    "kip",
    "support",
    "help",
    "root",
    "system",
    "about",
    "settings",
  ];
  it("cannot claim any reserved handle", async () => {
    for (const handle of RESERVED) {
      await assertFails(claimHandle(credentialed("u1"), "u1", handle));
    }
  });

  it("cannot claim a malformed handle (bad chars / too short / leading digit)", async () => {
    await assertFails(claimHandle(credentialed("u1"), "u1", "ab"));
    await assertFails(claimHandle(credentialed("u1"), "u1", "1abc"));
    await assertFails(claimHandle(credentialed("u1"), "u1", "Bad_Caps"));
  });

  // Permanent, which is what makes going private reversible.
  it("cannot release a handle, even your own", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "usernames", "mine"), { uid: "u1" });
      await setDoc(doc(db, "usernames", "theirs"), { uid: "u2" });
    });
    await assertFails(deleteDoc(doc(authed("u1"), "usernames", "mine")));
    await assertFails(deleteDoc(doc(authed("u1"), "usernames", "theirs")));
  });

  it("cannot mark yourself searchable without a handle", async () => {
    await assertFails(
      setDoc(doc(authed("u1"), "users", "u1"), {
        displayName: "U",
        searchable: true,
      }),
    );
  });

  it("can mark yourself searchable with a handle you own", async () => {
    await seed((db) => setDoc(doc(db, "usernames", "mine"), { uid: "u1" }));
    await assertSucceeds(
      setDoc(doc(authed("u1"), "users", "u1"), {
        displayName: "U",
        username: "mine",
        searchable: true,
      }),
    );
  });

  it("can write your profile with a handle you own", async () => {
    await seed((db) => setDoc(doc(db, "usernames", "mine"), { uid: "u1" }));
    await assertSucceeds(
      setDoc(doc(authed("u1"), "users", "u1"), {
        username: "mine",
        displayName: "U",
      }),
    );
  });

  it("cannot display a handle you never claimed in the registry", async () => {
    // usernames/alice belongs to someone else; u1 must not be able to show it.
    await seed((db) => setDoc(doc(db, "usernames", "alice"), { uid: "alice" }));
    await assertFails(
      setDoc(doc(authed("u1"), "users", "u1"), {
        username: "alice",
        displayName: "Not Alice",
      }),
    );
  });

  // The promise this schema makes loudest: an address lives on the Auth account
  // and nowhere else. Until the key set was pinned only the client's habits kept
  // it out of a document every friend can read.
  it("cannot park an address or a number on a profile", async () => {
    await assertFails(
      setDoc(doc(authed("u1"), "users", "u1"), {
        displayName: "U",
        email: "u1@example.com",
      }),
    );
    await assertFails(
      setDoc(doc(authed("u1"), "users", "u1"), {
        displayName: "U",
        phoneNumber: "+15551234567",
      }),
    );
  });

  // The other side of that pin: every field the app really writes still passes,
  // so tightening the list can't quietly break a rename or a fresh profile.
  it("can write every field a profile really has", async () => {
    await seed((db) => setDoc(doc(db, "usernames", "mine"), { uid: "u1" }));
    await assertSucceeds(
      setDoc(doc(authed("u1"), "users", "u1"), {
        username: "mine",
        displayName: "U",
        photoURL: null,
        searchable: true,
        createdAt: serverTimestamp(),
      }),
    );
  });
});

// Going private stops inbound requests outright, not just in the UI. The sender's
// name and handle are pinned because the recipient can't check them and they go
// straight into an email.
// The tier boundary. Everything a participant without a credential may do, it may
// do because no rule MENTIONS how they signed in — correctness by omission, which
// is the kind that vanishes when someone adds a provider check for a good local
// reason. These pin it from both sides.
// Leaving has to be possible. The write rule can never pass for a delete — it
// names `request.resource.data`, which a delete has none of — so this was
// impossible rather than forbidden until an explicit rule said otherwise.
// Leaving is a request now: the client writes `deletions/{uid}` and a Cloud
// Function tears the account down with the Admin SDK, retrying until it
// finishes. What the rules have to hold is that nobody can start one for
// somebody else, read who is leaving, or interfere with a teardown under way —
// the function owns this document's whole life.
describe("leaving", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", OWNER), { displayName: "Owner" });
    });
  });

  it("asks for its own deletion", async () => {
    await assertSucceeds(
      setDoc(doc(authed(OWNER), "deletions", OWNER), {
        requestedAt: serverTimestamp(),
      }),
    );
  });

  // Nothing about this is gated on a credential: an account with no way back in
  // is the one this is the ONLY exit for.
  it("cannot ask for anyone else's", async () => {
    await assertFails(
      setDoc(doc(authed(STRANGER), "deletions", OWNER), {
        requestedAt: serverTimestamp(),
      }),
    );
  });

  it("signed out asks for nothing", async () => {
    await assertFails(
      setDoc(doc(anon(), "deletions", OWNER), {
        requestedAt: serverTimestamp(),
      }),
    );
  });

  // The app watches this to draw its progress, so the owner reads it.
  it("reads its own, and nobody else's", async () => {
    await seed((db) =>
      setDoc(doc(db, "deletions", OWNER), {
        requestedAt: Timestamp.now(),
        phase: "places",
      }),
    );
    await assertSucceeds(getDoc(doc(authed(OWNER), "deletions", OWNER)));
    await assertFails(getDoc(doc(authed(STRANGER), "deletions", OWNER)));
  });

  it("cannot enumerate who is leaving", async () => {
    await seed((db) =>
      setDoc(doc(db, "deletions", OWNER), { requestedAt: Timestamp.now() }),
    );
    await assertFails(getDocs(collection(authed(OWNER), "deletions")));
  });

  // The phase is the function's word, not the account's: a client that could
  // write it could report a teardown as finished that never ran.
  it("cannot rewrite its own progress", async () => {
    await seed((db) =>
      setDoc(doc(db, "deletions", OWNER), {
        requestedAt: Timestamp.now(),
        phase: "stays",
      }),
    );
    await assertFails(
      updateDoc(doc(authed(OWNER), "deletions", OWNER), { phase: "account" }),
    );
  });

  // Clearing it would abandon a teardown already under way, leaving exactly the
  // half-dismantled account this whole design exists to stop producing.
  it("cannot call it off once asked", async () => {
    await seed((db) =>
      setDoc(doc(db, "deletions", OWNER), { requestedAt: Timestamp.now() }),
    );
    await assertFails(deleteDoc(doc(authed(OWNER), "deletions", OWNER)));
    await assertFails(deleteDoc(doc(authed(STRANGER), "deletions", OWNER)));
  });

  // The other half of that: a teardown that has GIVEN UP leaves this document
  // standing forever, and while it stands the app draws its deletion screen
  // ahead of every other gate. Nothing else removes one — no TTL, and the reaper
  // skips an account that still has a profile — so without this the failure
  // locks the account out of kip on every device, permanently.
  it("clears a teardown that gave up", async () => {
    await seed((db) =>
      setDoc(doc(db, "deletions", OWNER), {
        requestedAt: Timestamp.now(),
        phase: "places",
        attempts: 5,
        error: "gave-up",
      }),
    );
    await assertFails(deleteDoc(doc(authed(STRANGER), "deletions", OWNER)));
    await assertSucceeds(deleteDoc(doc(authed(OWNER), "deletions", OWNER)));
  });

  // The error is what says the function has stopped, so an empty one says
  // nothing: a client writing a blank string into a field it can't write anyway
  // must not be the difference between a running teardown and a cancelled one.
  it("is not cleared by an error that says nothing", async () => {
    await seed((db) =>
      setDoc(doc(db, "deletions", OWNER), {
        requestedAt: Timestamp.now(),
        error: "",
      }),
    );
    await assertFails(deleteDoc(doc(authed(OWNER), "deletions", OWNER)));
  });

  // Asking again is a create, which is what restarts the function's attempt
  // budget — a merge onto the cleared document would be an update and refused.
  it("asks again once the failed one is cleared, and not before", async () => {
    await seed((db) =>
      setDoc(doc(db, "deletions", OWNER), {
        requestedAt: Timestamp.now(),
        error: "gave-up",
      }),
    );
    // A second ask over a document that is still there is an update, whatever
    // the client calls it — which is why `requestDeletion` reads the document
    // back rather than reporting the refusal as "nothing has been deleted".
    await assertFails(
      setDoc(doc(authed(OWNER), "deletions", OWNER), {
        requestedAt: serverTimestamp(),
      }),
    );
    await assertSucceeds(deleteDoc(doc(authed(OWNER), "deletions", OWNER)));
    await assertSucceeds(
      setDoc(doc(authed(OWNER), "deletions", OWNER), {
        requestedAt: serverTimestamp(),
      }),
    );
  });

  it("carries nothing but its own timestamp", async () => {
    await assertFails(
      setDoc(doc(authed(OWNER), "deletions", OWNER), {
        requestedAt: serverTimestamp(),
        phase: "account",
      }),
    );
    // Unforgeable, like a debug event's: a request can't be lodged as having
    // been made at some other time.
    await assertFails(
      setDoc(doc(authed(OWNER), "deletions", OWNER), {
        requestedAt: Timestamp.fromMillis(0),
      }),
    );
  });

  // The profile now outlives the client entirely — only the Admin SDK removes
  // one. A client that could still delete its own could do it WITHOUT asking
  // for the teardown, which is the half-dismantled account again.
  it("no longer deletes its own profile", async () => {
    await assertFails(deleteDoc(doc(authed(OWNER), "users", OWNER)));
    await assertFails(deleteDoc(doc(authed(STRANGER), "users", OWNER)));
  });
});

describe("a participant with no credential", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "portals", "p1"), portal);
      await setDoc(doc(db, "users", OWNER), { displayName: "Owner" });
    });
  });

  // The write that turns a ticket into a participant. Self-only, provider-blind.
  it("writes its own profile with a display name", async () => {
    await assertSucceeds(
      setDoc(doc(authed(STRANGER), "users", STRANGER), {
        displayName: "Stranger",
      }),
    );
  });

  // Accepting is the write that matters: it lands in someone ELSE's collection,
  // and `edgeMatchesWriter` pins it against the accepter's profile. A profile is
  // a profile whether or not an account can be signed back into.
  it("accepts a request, and the pin holds against its profile", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", STRANGER), {
        displayName: "Stranger",
        username: "",
      });
      await setDoc(doc(db, "connectRequests", `${OWNER}_${STRANGER}`), {
        ...request,
        from: OWNER,
        to: STRANGER,
        fromName: "Owner",
        fromUsername: "",
      });
    });
    const db = authed(STRANGER);
    const batch = writeBatch(db);
    batch.set(doc(db, "users", OWNER, "friends", STRANGER), {
      displayName: "Stranger",
      username: "",
      photoURL: null,
      since: serverTimestamp(),
    });
    batch.delete(doc(db, "connectRequests", `${OWNER}_${STRANGER}`));
    await assertSucceeds(batch.commit());
  });

  // The same write wearing a name it hasn't got.
  it("cannot accept under a name that isn't its own", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", STRANGER), {
        displayName: "Stranger",
        username: "",
      });
      await setDoc(doc(db, "connectRequests", `${OWNER}_${STRANGER}`), {
        ...request,
        from: OWNER,
        to: STRANGER,
        fromName: "Owner",
        fromUsername: "",
      });
    });
    await assertFails(
      setDoc(doc(authed(STRANGER), "users", OWNER, "friends", STRANGER), {
        displayName: "kip Support",
        username: "",
        photoURL: null,
        since: serverTimestamp(),
      }),
    );
  });

  // Hosting is the one participant action that strands OTHER people when the
  // account is lost, so it is the one thing the rules refuse.
  it("cannot create a listing", async () => {
    await assertFails(
      setDoc(doc(authed(STRANGER), "listings", "l-new"), {
        ownerId: STRANGER,
        title: "A place",
        type: "ROOM",
      }),
    );
  });

  // The other half. A refusal test alone passes just as happily against a rule
  // that refuses everyone.
  it("but a credentialed account can", async () => {
    await assertSucceeds(
      setDoc(doc(credentialed(STRANGER), "listings", "l-new"), {
        ownerId: STRANGER,
        title: "A place",
        type: "ROOM",
      }),
    );
  });

  // The permissive half, and the half that actually rots. Each of these passes
  // because no rule MENTIONS how the caller signed in — so a provider check
  // added anywhere for a good local reason would empty the middle tier with
  // nothing else failing.
  it("sends a portal-routed connect request", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", STRANGER), {
        displayName: "Stranger",
        username: "stranger_h",
      });
    });
    await assertSucceeds(
      setDoc(
        doc(authed(STRANGER), "connectRequests", `${STRANGER}_${OWNER}`),
        request,
      ),
    );
  });

  it("reads a friend's listing once the edge exists", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "l1"), {
        ownerId: OWNER,
        title: "A place",
      });
      await setDoc(doc(db, "users", OWNER, "friends", STRANGER), {
        displayName: "Stranger",
        username: "",
        photoURL: null,
        since: Timestamp.now(),
      });
    });
    await assertSucceeds(getDoc(doc(authed(STRANGER), "listings", "l1")));
  });

  it("asks to stay through a portal grant", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", STRANGER), { displayName: "Stranger" });
      await setDoc(doc(db, "listings", "l1"), {
        ownerId: OWNER,
        title: "A place",
        publicPortalId: "p1",
      });
      await setDoc(doc(db, "listings", "l1", "windows", "w1"), {
        start: isoIn(3),
        end: isoIn(6),
        status: "OPEN",
        bookingId: null,
        publicPortalId: "p1",
      });
      await setDoc(doc(db, "portals", "p1", "grants", STRANGER), {
        expires: Timestamp.fromMillis(Date.now() + 86_400_000),
      });
    });
    await assertSucceeds(
      addDoc(collection(authed(STRANGER), "bookings"), {
        listingId: "l1",
        ownerId: OWNER,
        guestId: STRANGER,
        windowId: "w1",
        start: isoIn(3),
        end: isoIn(6),
        status: "REQUESTED",
        cancelledBy: null,
        cancelReason: null,
        createdAt: serverTimestamp(),
      }),
    );
  });

  // Transitive: searchable needs a registry-backed handle, and a handle needs a
  // credential. No second rule expresses this.
  // Searchability is gated TRANSITIVELY and this pins the actual mechanism:
  // `users` write carries no credential check at all, only "a displayed handle
  // must be one you own". What makes it unreachable without a credential is the
  // registry above — and the state this would otherwise test, an uncredentialed
  // account already owning a handle, cannot occur, because claiming one is
  // where the credential is demanded.
  it("cannot show a handle it does not own, credential or not", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "usernames", "taken_h"), { uid: OWNER });
    });
    for (const who of [authed(STRANGER), credentialed(STRANGER)]) {
      await assertFails(
        setDoc(doc(who, "users", STRANGER), {
          displayName: "Stranger",
          username: "taken_h",
          searchable: true,
        }),
      );
    }
  });
});

describe("connectRequests cannot spoof an identity", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", "u1"), {
        displayName: "Target",
        username: "u_one",
        searchable: true,
      });
      await setDoc(doc(db, "users", "sender"), {
        displayName: "Real Sender",
        username: "real_sender",
        searchable: true,
      });
    });
  });

  const base = {
    from: "sender",
    to: "u1",
    fromPhotoURL: null,
    toUsername: "u_one",
    portalId: null,
    createdAt: 0,
  };

  it("can ask under your own name and handle", async () => {
    await assertSucceeds(
      setDoc(doc(authed("sender"), "connectRequests", "sender_u1"), {
        ...base,
        fromName: "Real Sender",
        fromUsername: "real_sender",
      }),
    );
  });

  it("cannot invent a display name", async () => {
    await assertFails(
      setDoc(doc(authed("sender"), "connectRequests", "sender_u1"), {
        ...base,
        fromName: "Chase Fraud Alert",
        fromUsername: "real_sender",
      }),
    );
  });

  it("cannot wear someone else's handle", async () => {
    await assertFails(
      setDoc(doc(authed("sender"), "connectRequests", "sender_u1"), {
        ...base,
        fromName: "Real Sender",
        fromUsername: "chase_support",
      }),
    );
  });
});

describe("connectRequests (handle route, searchable gate)", () => {
  const req = {
    from: "sender",
    to: "u1",
    fromName: "Sender",
    fromUsername: "sender_h",
    fromPhotoURL: null,
    toUsername: "u_one",
    portalId: null,
    createdAt: 0,
  };

  it("can request a searchable user", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", "u1"), {
        displayName: "U",
        username: "u_one",
        searchable: true,
      });
      await setDoc(doc(db, "users", "sender"), {
        displayName: "Sender",
        username: "sender_h",
      });
    });
    await assertSucceeds(
      setDoc(doc(authed("sender"), "connectRequests", "sender_u1"), req),
    );
  });

  it("cannot request a private user, even knowing their uid", async () => {
    await seed((db) =>
      setDoc(doc(db, "users", "u1"), { displayName: "U", username: "u_one" }),
    );
    await assertFails(
      setDoc(doc(authed("sender"), "connectRequests", "sender_u1"), req),
    );
  });

  it("cannot request a user who has no profile at all", async () => {
    await assertFails(
      setDoc(doc(authed("sender"), "connectRequests", "sender_u1"), req),
    );
  });

  it("cannot send a request on someone else's behalf", async () => {
    await seed((db) =>
      setDoc(doc(db, "users", "u1"), {
        displayName: "U",
        username: "u_one",
        searchable: true,
      }),
    );
    await assertFails(
      setDoc(doc(authed("impostor"), "connectRequests", "sender_u1"), req),
    );
  });
});

// A pointer re-read on every use, so it dies with the booking and no cancel
// route has to remember it.
describe("guest access is only as live as its booking", () => {
  const GUEST = "guest9";
  const confirmed = {
    listingId: "LG",
    ownerId: OWNER,
    guestId: GUEST,
    windowId: "wg",
    start: isoIn(10),
    end: isoIn(14),
    status: "CONFIRMED",
    hostName: "Owner",
    hostPhotoURL: null,
    guestName: "Guest",
    guestPhotoURL: null,
    createdAt: 0,
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LG"), {
        ownerId: OWNER,
        title: "Sunny room",
        publicPortalId: null,
      });
      await setDoc(doc(db, "bookings", "bg"), confirmed);
    });
  });

  it("a guest can self-issue access naming their own confirmed booking", async () => {
    await assertSucceeds(
      setDoc(doc(authed(GUEST), "listings", "LG", "guests", GUEST), {
        bookingId: "bg",
      }),
    );
  });

  // The client re-claims on every load, so all but the first are rewrites — and
  // a permanent stream of permission-denied is how a real failure gets missed.
  it("re-claiming is idempotent, not denied", async () => {
    await seed((db) =>
      setDoc(doc(db, "listings", "LG", "guests", GUEST), { bookingId: "bg" }),
    );
    await assertSucceeds(
      setDoc(doc(authed(GUEST), "listings", "LG", "guests", GUEST), {
        bookingId: "bg",
      }),
    );
  });

  it("cannot rewrite an existing pointer onto a booking that isn't theirs", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LG", "guests", GUEST), {
        bookingId: "bg",
      });
      await setDoc(doc(db, "bookings", "bstranger"), {
        listingId: "LG",
        ownerId: OWNER,
        guestId: "someone-else",
        status: "CONFIRMED",
      });
    });
    await assertFails(
      setDoc(doc(authed(GUEST), "listings", "LG", "guests", GUEST), {
        bookingId: "bstranger",
      }),
    );
  });

  it("cannot point at someone else's booking", async () => {
    await assertFails(
      setDoc(
        doc(authed("freeloader"), "listings", "LG", "guests", "freeloader"),
        { bookingId: "bg" },
      ),
    );
  });

  it("cannot point at a booking for a different listing", async () => {
    await seed((db) =>
      setDoc(doc(db, "listings", "LOTHER"), { ownerId: OWNER }),
    );
    await assertFails(
      setDoc(doc(authed(GUEST), "listings", "LOTHER", "guests", GUEST), {
        bookingId: "bg",
      }),
    );
  });

  it("the pointer unlocks the listing while the booking stands", async () => {
    await assertFails(getDoc(doc(authed(GUEST), "listings", "LG")));
    await seed((db) =>
      setDoc(doc(db, "listings", "LG", "guests", GUEST), { bookingId: "bg" }),
    );
    await assertSucceeds(getDoc(doc(authed(GUEST), "listings", "LG")));
  });

  // The whole point: no cancel path has to remember to tear the pointer down.
  it("cancelling the booking revokes the listing, pointer left in place", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LG", "guests", GUEST), {
        bookingId: "bg",
      });
      await setDoc(doc(db, "bookings", "bg"), {
        ...confirmed,
        status: "CANCELLED",
      });
    });
    await assertFails(getDoc(doc(authed(GUEST), "listings", "LG")));
  });

  it("a pointer at a booking that no longer exists grants nothing", async () => {
    await seed((db) =>
      setDoc(doc(db, "listings", "LG", "guests", GUEST), {
        bookingId: "vanished",
      }),
    );
    await assertFails(getDoc(doc(authed(GUEST), "listings", "LG")));
  });

  it("bookings can never be deleted, by either party", async () => {
    await assertFails(deleteDoc(doc(authed(OWNER), "bookings", "bg")));
    await assertFails(deleteDoc(doc(authed(GUEST), "bookings", "bg")));
  });
});

// Nothing else can reach into someone else's friends list, so without this the
// copy is stale forever after a rename.
describe("friend edges heal on rename", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", "me"), {
        displayName: "New Name",
        username: "me_h",
      });
      await setDoc(doc(db, "users", "them", "friends", "me"), {
        username: "me_h",
        displayName: "Old Name",
        photoURL: null,
        since: 0,
      });
    });
  });

  it("you can heal the entry describing YOU to your real name", async () => {
    await assertSucceeds(
      updateDoc(doc(authed("me"), "users", "them", "friends", "me"), {
        displayName: "New Name",
      }),
    );
  });

  it("only your name and photo — not the handle or anything else", async () => {
    await assertFails(
      updateDoc(doc(authed("me"), "users", "them", "friends", "me"), {
        username: "stolen_h",
      }),
    );
  });

  // Scoping WHICH fields may change is not checking their values: without this,
  // renaming yourself to "kip Support" in every friend's list was permitted.
  it("cannot heal your name to something that isn't yours", async () => {
    await assertFails(
      updateDoc(doc(authed("me"), "users", "them", "friends", "me"), {
        displayName: "kip Support",
      }),
    );
  });

  it("you cannot rewrite someone else's entry", async () => {
    await assertFails(
      updateDoc(doc(authed("impostor"), "users", "them", "friends", "me"), {
        displayName: "Impostor",
      }),
    );
  });
});

// A booked slot's dates are frozen, so date equality alone would match a second
// ask. Confirming is two writes that must travel together — alone, the booking
// write leaves the slot OPEN and the next confirm passes the same check.
describe("a confirm must hand over the slot", () => {
  const G1 = "cg1";
  const G2 = "cg2";
  const seedBooking = (id: string, guestId: string) => ({
    listingId: "LH",
    ownerId: OWNER,
    guestId,
    windowId: "wh",
    start: isoIn(10),
    end: isoIn(14),
    status: "REQUESTED",
    cancelledBy: null,
    cancelReason: null,
    guestName: "G",
    createdAt: 0,
    id,
  });

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LH"), { ownerId: OWNER });
      await setDoc(doc(db, "listings", "LH", "windows", "wh"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
      });
      await setDoc(doc(db, "bookings", "h1"), seedBooking("h1", G1));
      await setDoc(doc(db, "bookings", "h2"), seedBooking("h2", G2));
    });
  });

  it("confirming without flipping the slot is refused", async () => {
    await assertFails(
      updateDoc(doc(authed(OWNER), "bookings", "h1"), { status: "CONFIRMED" }),
    );
  });

  it("confirming together with the slot flip is allowed", async () => {
    const db = authed(OWNER);
    const batch = writeBatch(db);
    batch.update(doc(db, "bookings", "h1"), { status: "CONFIRMED" });
    batch.update(doc(db, "listings", "LH", "windows", "wh"), {
      status: "BOOKED",
      bookingId: "h1",
    });
    await assertSucceeds(batch.commit());
  });

  // Pinned to the booking rather than to its guest, so one guest's second ask
  // can't be answered by handing them a slot promised to the first.
  it("the slot must be handed to THAT booking, not another", async () => {
    const db = authed(OWNER);
    const batch = writeBatch(db);
    batch.update(doc(db, "bookings", "h1"), { status: "CONFIRMED" });
    batch.update(doc(db, "listings", "LH", "windows", "wh"), {
      status: "BOOKED",
      bookingId: "h2",
    });
    await assertFails(batch.commit());
  });
});

describe("a slot holds one stay", () => {
  const A = "guestA";
  const B = "guestB";
  const ask = {
    listingId: "LS",
    ownerId: OWNER,
    windowId: "ws",
    start: isoIn(10),
    end: isoIn(14),
    status: "REQUESTED",
    hostName: "Owner",
    hostPhotoURL: null,
    guestName: "Guest",
    guestPhotoURL: null,
    createdAt: 0,
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LS"), { ownerId: OWNER });
      await setDoc(doc(db, "users", OWNER, "friends", A), { displayName: "A" });
      await setDoc(doc(db, "users", OWNER, "friends", B), { displayName: "B" });
      await setDoc(doc(db, "listings", "LS", "windows", "ws"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "BOOKED",
        autoAccept: false,
        details: "",
        bookingId: "bsA",
      });
    });
  });

  it("cannot ask for a slot someone else already holds", async () => {
    await assertFails(
      setDoc(doc(authed(B), "bookings", "b2"), { ...ask, guestId: B }),
    );
  });

  it("cannot confirm a second stay onto a held slot", async () => {
    await seed((db) =>
      setDoc(doc(db, "bookings", "b3"), { ...ask, guestId: B }),
    );
    await assertFails(
      updateDoc(doc(authed(OWNER), "bookings", "b3"), { status: "CONFIRMED" }),
    );
  });

  it("a slot is born free — the owner cannot create one already held", async () => {
    await assertFails(
      setDoc(doc(authed(OWNER), "listings", "LS", "windows", "sneaky"), {
        start: isoIn(40),
        end: isoIn(44),
        status: "BOOKED",
        autoAccept: false,
        details: "",
        bookingId: "someone-elses-booking",
      }),
    );
    await assertSucceeds(
      setDoc(doc(authed(OWNER), "listings", "LS", "windows", "fine"), {
        start: isoIn(40),
        end: isoIn(44),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
      }),
    );
  });
});

describe("mail is not a client-writable collection", () => {
  it("nobody can enqueue mail", async () => {
    await assertFails(
      setDoc(doc(authed(OWNER), "mail", "m1"), {
        to: ["someone@example.com"],
        message: { subject: "hi", text: "hi" },
      }),
    );
  });
});

// A trigger can't see the writer, so you may only ever stamp yourself.
describe("cancellation attribution", () => {
  const GUEST = "cg";
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LC"), { ownerId: OWNER });
      await setDoc(doc(db, "listings", "LC", "windows", "wc"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
      });
      await setDoc(doc(db, "bookings", "bc"), {
        listingId: "LC",
        ownerId: OWNER,
        guestId: GUEST,
        windowId: "wc",
        start: isoIn(10),
        end: isoIn(14),
        status: "REQUESTED",
        cancelledBy: null,
        cancelReason: null,
        hostName: "Owner",
        hostPhotoURL: null,
        guestName: "Guest",
        guestPhotoURL: null,
        createdAt: 0,
      });
    });
  });

  it("the host can decline, stamping themselves", async () => {
    await assertSucceeds(
      updateDoc(doc(authed(OWNER), "bookings", "bc"), {
        status: "CANCELLED",
        cancelledBy: OWNER,
        cancelReason: "DECLINED",
      }),
    );
  });

  it("cannot pin the cancellation on the other party", async () => {
    await assertFails(
      updateDoc(doc(authed(OWNER), "bookings", "bc"), {
        status: "CANCELLED",
        cancelledBy: GUEST,
        cancelReason: "WITHDRAWN",
      }),
    );
  });

  it("still nothing but status and attribution may change", async () => {
    await assertFails(
      updateDoc(doc(authed(OWNER), "bookings", "bc"), {
        status: "CANCELLED",
        cancelledBy: OWNER,
        guestName: "Someone Else",
      }),
    );
  });
});

describe("bookings (field validation)", () => {
  const GUEST = "guest1";
  const base = {
    listingId: "L1",
    ownerId: OWNER,
    guestId: GUEST,
    windowId: "w-normal",
    start: isoIn(10),
    end: isoIn(14),
    createdAt: serverTimestamp(),
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "L1"), { ownerId: OWNER });
      await setDoc(doc(db, "users", GUEST), { displayName: "Guest One" });
      await setDoc(doc(db, "users", OWNER), { displayName: "Owner One" });
      await setDoc(doc(db, "users", OWNER, "friends", GUEST), { since: 0 });
      await setDoc(doc(db, "listings", "L1", "windows", "w-normal"), {
        start: base.start, end: base.end, status: "OPEN", autoAccept: false, details: "",
      });
      await setDoc(doc(db, "listings", "L1", "windows", "w-auto"), {
        start: base.start, end: base.end, status: "OPEN", autoAccept: true, details: "",
      });
      await setDoc(doc(db, "listings", "L1", "windows", "w-auto-booked"), {
        start: base.start, end: base.end, status: "BOOKED", autoAccept: true, details: "",
        bookingId: "someone-elses-booking",
      });
    });
  });

  it("a friend can create a REQUESTED booking", async () => {
    await assertSucceeds(
      setDoc(doc(authed(GUEST), "bookings", "bk1"), { ...base, status: "REQUESTED" }),
    );
  });

  it("a friend cannot self-create a CONFIRMED booking on a non-auto window", async () => {
    await assertFails(
      setDoc(doc(authed(GUEST), "bookings", "bk2"), { ...base, status: "CONFIRMED" }),
    );
  });

  // Two writes here too, or the slot stays open for the next person as well.
  it("a friend CAN instant-book, taking the slot in the same commit", async () => {
    const db = authed(GUEST);
    const batch = writeBatch(db);
    batch.set(doc(db, "bookings", "bk3"), {
      ...base,
      windowId: "w-auto",
      status: "CONFIRMED",
    });
    batch.update(doc(db, "listings", "L1", "windows", "w-auto"), {
      status: "BOOKED",
      bookingId: "bk3",
    });
    await assertSucceeds(batch.commit());
  });

  it("instant-booking without taking the slot is refused", async () => {
    await assertFails(
      setDoc(doc(authed(GUEST), "bookings", "bk3b"), {
        ...base,
        windowId: "w-auto",
        status: "CONFIRMED",
      }),
    );
  });

  it("a friend cannot double-book an already-BOOKED auto-accept window", async () => {
    await assertFails(
      setDoc(doc(authed(GUEST), "bookings", "bk3b"), {
        ...base,
        windowId: "w-auto-booked",
        status: "CONFIRMED",
      }),
    );
  });

  it("cannot set ownerId to someone who doesn't own the listing", async () => {
    // The friend check passes; it's the ownerId check that blocks this.
    await seed((db) => setDoc(doc(db, "users", "victim", "friends", GUEST), { since: 0 }));
    await assertFails(
      setDoc(doc(authed(GUEST), "bookings", "bk4"), {
        ...base,
        ownerId: "victim",
        status: "REQUESTED",
      }),
    );
  });

  it("a guest cannot self-confirm their pending booking via update", async () => {
    await seed((db) =>
      setDoc(doc(db, "bookings", "bk5"), { ...base, status: "REQUESTED" }),
    );
    await assertFails(
      updateDoc(doc(authed(GUEST), "bookings", "bk5"), { status: "CONFIRMED" }),
    );
  });

  it("a guest can cancel their own booking via update", async () => {
    await seed((db) =>
      setDoc(doc(db, "bookings", "bk6"), { ...base, status: "REQUESTED" }),
    );
    await assertSucceeds(
      updateDoc(doc(authed(GUEST), "bookings", "bk6"), {
        status: "CANCELLED",
        cancelledBy: GUEST,
        cancelReason: "WITHDRAWN",
      }),
    );
  });

  it("the owner can confirm a pending booking, taking the slot with it", async () => {
    await seed((db) =>
      setDoc(doc(db, "bookings", "bk7"), { ...base, status: "REQUESTED" }),
    );
    const db = authed(OWNER);
    const batch = writeBatch(db);
    batch.update(doc(db, "bookings", "bk7"), { status: "CONFIRMED" });
    batch.update(doc(db, "listings", "L1", "windows", "w-normal"), {
      status: "BOOKED",
      bookingId: "bk7",
    });
    await assertSucceeds(batch.commit());
  });

  it("neither party can rewrite a link/party field", async () => {
    await seed((db) =>
      setDoc(doc(db, "bookings", "bk8"), { ...base, status: "CONFIRMED" }),
    );
    await assertFails(
      updateDoc(doc(authed(OWNER), "bookings", "bk8"), { guestId: "intruder" }),
    );
  });
});

// The host may cancel a confirmed stay, but not quietly move it.
describe("windows (a booked slot's dates are frozen)", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LW"), { ownerId: OWNER });
      await setDoc(doc(db, "listings", "LW", "windows", "wb"), {
        start: isoIn(20),
        end: isoIn(24),
        status: "BOOKED",
        autoAccept: false,
        details: "",
        bookingId: "bw",
      });
      await setDoc(doc(db, "listings", "LW", "windows", "wo"), {
        start: isoIn(30),
        end: isoIn(34),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
      });
    });
  });

  it("the host cannot move a booked slot's dates", async () => {
    await assertFails(
      updateDoc(doc(authed(OWNER), "listings", "LW", "windows", "wb"), {
        start: isoIn(60),
        end: isoIn(64),
      }),
    );
  });

  it("the host can still edit a booked slot's notes", async () => {
    await assertSucceeds(
      updateDoc(doc(authed(OWNER), "listings", "LW", "windows", "wb"), {
        details: "Back late on the first night",
      }),
    );
  });

  it("the host can freely edit an open slot", async () => {
    await assertSucceeds(
      updateDoc(doc(authed(OWNER), "listings", "LW", "windows", "wo"), {
        start: isoIn(60),
        end: isoIn(64),
      }),
    );
  });

  it("the host can still release a booked slot (cancel)", async () => {
    await seed((db) =>
      setDoc(doc(db, "bookings", "bw"), {
        listingId: "LW",
        ownerId: OWNER,
        guestId: "wguest",
        windowId: "wb",
        start: isoIn(20),
        end: isoIn(24),
        status: "CONFIRMED",
        cancelledBy: null,
        cancelReason: null,
      }),
    );
    const db = authed(OWNER);
    const batch = writeBatch(db);
    batch.update(doc(db, "bookings", "bw"), {
      status: "CANCELLED",
      cancelledBy: OWNER,
      cancelReason: "STAY_CANCELLED",
    });
    batch.update(doc(db, "listings", "LW", "windows", "wb"), {
      status: "OPEN",
      bookingId: null,
    });
    await assertSucceeds(batch.commit());
  });
});

// The backstop behind the UI, and it matters because reviving an old slot would
// revive the stale asks still pointing at it.
describe("windows (an expired slot's dates are frozen)", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LX"), { ownerId: OWNER });
      await setDoc(doc(db, "listings", "LX", "windows", "wpast"), {
        start: isoIn(-30),
        end: isoIn(-26),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
      });
    });
  });

  it("the host cannot move an expired slot into the future", async () => {
    await assertFails(
      updateDoc(doc(authed(OWNER), "listings", "LX", "windows", "wpast"), {
        start: isoIn(10),
        end: isoIn(14),
      }),
    );
  });

  it("nor nudge it by a single day", async () => {
    await assertFails(
      updateDoc(doc(authed(OWNER), "listings", "LX", "windows", "wpast"), {
        start: isoIn(-29),
        end: isoIn(-25),
      }),
    );
  });

  // Everything but the dates still works, so it can still be cleared away.
  it("the host can still edit an expired slot's notes", async () => {
    await assertSucceeds(
      updateDoc(doc(authed(OWNER), "listings", "LX", "windows", "wpast"), {
        details: "They left the keys with the neighbour",
      }),
    );
  });

  it("the host can still delete an expired slot", async () => {
    await assertSucceeds(
      deleteDoc(doc(authed(OWNER), "listings", "LX", "windows", "wpast")),
    );
  });

  // Yesterday in UTC, because `request.time` is UTC and `isExpired` is local —
  // a slot ending today must stay editable for someone west of UTC.
  it("a slot ending today is still editable", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LX", "windows", "wtoday"), {
        start: isoIn(-3),
        end: isoIn(0),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
      });
    });
    await assertSucceeds(
      updateDoc(doc(authed(OWNER), "listings", "LX", "windows", "wtoday"), {
        start: isoIn(5),
        end: isoIn(9),
      }),
    );
  });
});

describe("windows (guest field pinning)", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "L1"), { ownerId: OWNER });
      await setDoc(doc(db, "users", OWNER, "friends", STRANGER), { since: 0 });
      await setDoc(doc(db, "listings", "L1", "windows", "w-auto"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "OPEN",
        autoAccept: true,
        details: "",
        bookingId: null,
        publicPortalId: "pp1",
      });
    });
  });

  const claim = {
    listingId: "L1",
    ownerId: OWNER,
    guestId: STRANGER,
    windowId: "w-auto",
    start: isoIn(10),
    end: isoIn(14),
    status: "CONFIRMED",
    cancelledBy: null,
    cancelReason: null,
    createdAt: serverTimestamp(),
  };

  it("a friend can claim an auto-accept window (OPEN -> BOOKED)", async () => {
    const db = authed(STRANGER);
    const batch = writeBatch(db);
    batch.set(doc(db, "bookings", "bkc"), claim);
    batch.update(doc(db, "listings", "L1", "windows", "w-auto"), {
      status: "BOOKED",
      bookingId: "bkc",
    });
    await assertSucceeds(batch.commit());
  });

  // The flip alone used to pass, which let a friend mark a slot taken without
  // ever asking for it — a booking nobody could see, on dates nobody could use.
  it("claiming a slot without lodging the booking is refused", async () => {
    await assertFails(
      updateDoc(doc(authed(STRANGER), "listings", "L1", "windows", "w-auto"), {
        status: "BOOKED",
        bookingId: "bkc",
      }),
    );
  });

  it("a claiming friend cannot also change the slot's portal link", async () => {
    const db = authed(STRANGER);
    const batch = writeBatch(db);
    batch.set(doc(db, "bookings", "bkd"), claim);
    batch.update(doc(db, "listings", "L1", "windows", "w-auto"), {
      status: "BOOKED",
      bookingId: "bkd",
      publicPortalId: null,
    });
    await assertFails(batch.commit());
  });
});

// The one pair the other two routes can't serve.
describe("connectRequests (shared-booking route)", () => {
  const HOST = "sbhost";
  const GUEST = "sbguest";
  const stay = {
    listingId: "LSB",
    ownerId: HOST,
    guestId: GUEST,
    windowId: "wsb",
    start: isoIn(70),
    end: isoIn(74),
    status: "CONFIRMED",
    cancelledBy: null,
    cancelReason: null,
  };

  beforeEach(async () => {
    await seed(async (db) => {
      // Neither is searchable, and neither holds the other's link.
      await setDoc(doc(db, "users", HOST), { displayName: "Host" });
      await setDoc(doc(db, "users", GUEST), { displayName: "Guest" });
      await setDoc(doc(db, "bookings", "bsb"), stay);
      await setDoc(doc(db, "bookings", "bsb-pending"), {
        ...stay,
        status: "REQUESTED",
      });
      await setDoc(doc(db, "bookings", "bsb-other"), {
        ...stay,
        guestId: "someone-else",
      });
    });
  });

  const ask = (from: string, to: string, bookingId: string) =>
    setDoc(doc(authed(from), "connectRequests", `${from}_${to}`), {
      from,
      to,
      fromName: from === HOST ? "Host" : "Guest",
      fromUsername: "",
      fromPhotoURL: null,
      toUsername: "",
      bookingId,
      createdAt: 0,
    });

  it("a host can ask a guest they hosted", async () => {
    await assertSucceeds(ask(HOST, GUEST, "bsb"));
  });

  it("and the guest can ask the host — it's order-free", async () => {
    await assertSucceeds(ask(GUEST, HOST, "bsb"));
  });

  it("a stay that was only ever asked for doesn't count", async () => {
    await assertFails(ask(HOST, GUEST, "bsb-pending"));
  });

  it("cannot ride someone else's booking to reach a stranger", async () => {
    await assertFails(ask(HOST, GUEST, "bsb-other"));
  });

  it("cannot name a booking that doesn't exist", async () => {
    await assertFails(ask(HOST, GUEST, "no-such-booking"));
  });

  it("still refuses with no route at all", async () => {
    await assertFails(
      setDoc(doc(authed(HOST), "connectRequests", `${HOST}_${GUEST}`), {
        from: HOST,
        to: GUEST,
        fromName: "Host",
        fromUsername: "",
        fromPhotoURL: null,
        toUsername: "",
        createdAt: 0,
      }),
    );
  });
});

// A hide, not a delete: one document is the record for both parties.
describe("bookings (clearing a cancelled one)", () => {
  const HOST = "hbhost";
  const GUEST = "hbguest";
  const cancelled = {
    listingId: "LHB",
    ownerId: HOST,
    guestId: GUEST,
    windowId: "whb",
    start: isoIn(70),
    end: isoIn(74),
    status: "CANCELLED",
    cancelledBy: HOST,
    cancelReason: "STAY_CANCELLED",
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "bookings", "hb"), cancelled);
      await setDoc(doc(db, "bookings", "hb-live"), {
        ...cancelled,
        status: "CONFIRMED",
        cancelledBy: null,
        cancelReason: null,
      });
      await setDoc(doc(db, "bookings", "hb-theirs"), {
        ...cancelled,
        hiddenBy: [HOST],
      });
    });
  });

  // Must append: replacing the list drops the other party, and the rule refuses.
  it("either party can clear it from their own list", async () => {
    await assertSucceeds(
      updateDoc(doc(authed(GUEST), "bookings", "hb"), { hiddenBy: [GUEST] }),
    );
    await assertSucceeds(
      updateDoc(doc(authed(HOST), "bookings", "hb"), {
        hiddenBy: [GUEST, HOST],
      }),
    );
  });

  it("clearing yours leaves theirs alone", async () => {
    await assertSucceeds(
      updateDoc(doc(authed(GUEST), "bookings", "hb-theirs"), {
        hiddenBy: [HOST, GUEST],
      }),
    );
  });

  it("cannot clear it on the other party's behalf", async () => {
    await assertFails(
      updateDoc(doc(authed(GUEST), "bookings", "hb"), { hiddenBy: [HOST] }),
    );
  });

  it("cannot un-hide it for the other party", async () => {
    await assertFails(
      updateDoc(doc(authed(GUEST), "bookings", "hb-theirs"), {
        hiddenBy: [GUEST],
      }),
    );
  });

  it("a live stay cannot be tidied away", async () => {
    await assertFails(
      updateDoc(doc(authed(GUEST), "bookings", "hb-live"), {
        hiddenBy: [GUEST],
      }),
    );
  });

  it("hiding cannot smuggle another field through", async () => {
    await assertFails(
      updateDoc(doc(authed(GUEST), "bookings", "hb"), {
        hiddenBy: [GUEST],
        start: isoIn(100),
      }),
    );
  });

  it("a stranger cannot touch it at all", async () => {
    await assertFails(
      updateDoc(doc(authed("nosy"), "bookings", "hb"), { hiddenBy: ["nosy"] }),
    );
  });
});

// All three are pinned to the real profile, and all three must stay healable.
describe("friend edges (healing every copy of you)", () => {
  const ME = "healer";
  const FRIEND = "healfriend";

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", ME), {
        displayName: "New Name",
        username: "claimed_later",
        photoURL: "https://example.com/new.png",
      });
      // The edge as it was written before the handle and photo existed.
      await setDoc(doc(db, "users", FRIEND, "friends", ME), {
        displayName: "Old Name",
        username: "",
        photoURL: null,
        since: 0,
      });
    });
  });

  // Befriend someone, claim a handle later, and the edge's empty username no
  // longer matches — which used to deny every heal for that friend.
  it("can bring a pre-handle edge up to date", async () => {
    await assertSucceeds(
      updateDoc(doc(authed(ME), "users", FRIEND, "friends", ME), {
        displayName: "New Name",
        username: "claimed_later",
        photoURL: "https://example.com/new.png",
      }),
    );
  });

  it("still refuses a name that isn't yours", async () => {
    await assertFails(
      updateDoc(doc(authed(ME), "users", FRIEND, "friends", ME), {
        displayName: "kip Support",
        username: "claimed_later",
        photoURL: "https://example.com/new.png",
      }),
    );
  });

  // A copy the holder can't check, shown beside your name.
  it("refuses a photo that isn't the one on your profile", async () => {
    await assertFails(
      updateDoc(doc(authed(ME), "users", FRIEND, "friends", ME), {
        displayName: "New Name",
        username: "claimed_later",
        photoURL: "https://evil.example.com/tracker.png",
      }),
    );
  });

  it("cannot wear a handle registered to someone else", async () => {
    await assertFails(
      updateDoc(doc(authed(ME), "users", FRIEND, "friends", ME), {
        displayName: "New Name",
        username: "someone_else",
        photoURL: "https://example.com/new.png",
      }),
    );
  });

  it("cannot smuggle another field through the heal", async () => {
    await assertFails(
      updateDoc(doc(authed(ME), "users", FRIEND, "friends", ME), {
        displayName: "New Name",
        username: "claimed_later",
        photoURL: "https://example.com/new.png",
        since: 999,
      }),
    );
  });
});

// A share-link guest and their host can't read each other at all, which is why
// names were once copied onto every booking. That copy
// was unbounded; this is one hop, gated on the stay itself.
describe("reading someone you share a stay with", () => {
  const HOST = "hopowner";
  const GUEST = "hopguest";
  const stay = {
    listingId: "LHOP",
    ownerId: HOST,
    guestId: GUEST,
    windowId: "whop",
    start: isoIn(70),
    end: isoIn(74),
    status: "CONFIRMED",
  };

  beforeEach(async () => {
    await seed(async (db) => {
      // Neither searchable, no friendship between them.
      await setDoc(doc(db, "users", HOST), { displayName: "Host" });
      await setDoc(doc(db, "users", GUEST), { displayName: "Guest" });
      await setDoc(doc(db, "bookings", "bhop"), stay);
      await setDoc(doc(db, "bookings", "bhop-pending"), {
        ...stay,
        status: "REQUESTED",
      });
      await setDoc(doc(db, "bookings", "bhop-other"), {
        ...stay,
        guestId: "a-stranger",
      });
    });
  });

  const point = (reader: string, subject: string, bookingId: string) =>
    setDoc(doc(authed(reader), "users", subject, "knownBy", reader), {
      bookingId,
    });

  it("is refused with no pointer", async () => {
    await assertFails(getDoc(doc(authed(GUEST), "users", HOST)));
  });

  it("the pointer is self-issued, and then the profile reads", async () => {
    await assertSucceeds(point(GUEST, HOST, "bhop"));
    await assertSucceeds(getDoc(doc(authed(GUEST), "users", HOST)));
  });

  it("works in the other direction too", async () => {
    await assertSucceeds(point(HOST, GUEST, "bhop"));
    await assertSucceeds(getDoc(doc(authed(HOST), "users", GUEST)));
  });

  it("cannot be issued for a stay that was only asked for", async () => {
    await assertFails(point(GUEST, HOST, "bhop-pending"));
  });

  it("cannot ride someone else's booking to reach a stranger", async () => {
    await assertFails(point(GUEST, HOST, "bhop-other"));
  });

  it("cannot be issued in someone else's name", async () => {
    await assertFails(
      setDoc(doc(authed("nosy"), "users", HOST, "knownBy", GUEST), {
        bookingId: "bhop",
      }),
    );
  });

  // Re-read on every use, so it dies with the stay.
  it("goes inert when the stay is cancelled", async () => {
    await assertSucceeds(point(GUEST, HOST, "bhop"));
    await seed((db) =>
      setDoc(doc(db, "bookings", "bhop"), { ...stay, status: "CANCELLED" }),
    );
    await assertFails(getDoc(doc(authed(GUEST), "users", HOST)));
  });

  it("is useless to anyone else", async () => {
    await assertSucceeds(point(GUEST, HOST, "bhop"));
    await assertFails(getDoc(doc(authed("nosy"), "users", HOST)));
  });
});

// Nothing marks a booking completed, so a pointer hanging off one has to age out
// on the date itself, or a single stay grants profile reads forever.
describe("a stay stops granting sight once it's well past", () => {
  const HOST = "sightowner";
  const GUEST = "sightguest";
  const stay = (id: string, endOffset: number, status = "CONFIRMED") => ({
    id,
    doc: {
      listingId: "LSIGHT",
      ownerId: HOST,
      guestId: GUEST,
      windowId: "wsight",
      start: isoIn(endOffset - 3),
      end: isoIn(endOffset),
      status,
    },
  });

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", HOST), { displayName: "Host" });
      await setDoc(doc(db, "users", GUEST), { displayName: "Guest" });
      for (const [id, offset, status] of [
        ["recent", -10, "CONFIRMED"],
        ["ancient", -400, "CONFIRMED"],
        ["asked", 20, "REQUESTED"],
      ] as const) {
        const built = stay(`b_${id}`, offset, status);
        await setDoc(doc(db, "bookings", built.id), built.doc);
      }
    });
  });

  const point = (reader: string, subject: string, bookingId: string) =>
    setDoc(doc(authed(reader), "users", subject, "knownBy", reader), {
      bookingId,
    });

  it("a stay from last week still lets them look you up", async () => {
    await assertSucceeds(point(GUEST, HOST, "b_recent"));
    await assertSucceeds(getDoc(doc(authed(GUEST), "users", HOST)));
  });

  it("a stay from last year does not", async () => {
    await assertFails(point(GUEST, HOST, "b_ancient"));
  });

  // One issued while the stay was fresh stops matching on its own.
  it("a pointer issued while it was fresh goes inert with age", async () => {
    await assertSucceeds(point(GUEST, HOST, "b_recent"));
    await seed((db) =>
      setDoc(doc(db, "bookings", "b_recent"), stay("b_recent", -400).doc),
    );
    await assertFails(getDoc(doc(authed(GUEST), "users", HOST)));
  });

  // Confirming a stranger called "Someone" is the moment identity matters most.
  it("a host can look up whoever asked, before confirming", async () => {
    await assertSucceeds(point(HOST, GUEST, "b_asked"));
    await assertSucceeds(getDoc(doc(authed(HOST), "users", GUEST)));
  });

  // Being asked is not consent to be looked up.
  it("but asking does not let the guest look up the host", async () => {
    await assertFails(point(GUEST, HOST, "b_asked"));
  });
});

// A booking's status machine, not just its fields.
describe("booking transitions", () => {
  const HOST = "transowner";
  const GUEST = "transguest";
  const base = {
    listingId: "LTRANS",
    ownerId: HOST,
    guestId: GUEST,
    windowId: "wtrans",
    start: isoIn(10),
    end: isoIn(14),
    cancelledBy: null,
    cancelReason: null,
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LTRANS"), { ownerId: HOST });
      await setDoc(doc(db, "listings", "LTRANS", "windows", "wtrans"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
      });
      await setDoc(doc(db, "bookings", "t_cancelled"), {
        ...base,
        status: "CANCELLED",
        cancelledBy: GUEST,
        cancelReason: "WITHDRAWN",
      });
      await setDoc(doc(db, "bookings", "t_confirmed"), {
        ...base,
        status: "CONFIRMED",
      });
    });
  });

  // Reachable without a crafted client: the guest withdraws, the host's screen
  // still says Pending, the host taps Confirm.
  it("a withdrawn ask cannot be confirmed back to life", async () => {
    await assertFails(
      updateDoc(doc(authed(HOST), "bookings", "t_cancelled"), {
        status: "CONFIRMED",
      }),
    );
  });

  it("a cancelled booking cannot be reopened as a request either", async () => {
    await assertFails(
      updateDoc(doc(authed(HOST), "bookings", "t_cancelled"), {
        status: "REQUESTED",
      }),
    );
  });

  it("a confirmed stay cannot be pushed back to pending", async () => {
    await assertFails(
      updateDoc(doc(authed(HOST), "bookings", "t_confirmed"), {
        status: "REQUESTED",
      }),
    );
  });

  it("cancelling a confirmed stay still works", async () => {
    await assertSucceeds(
      updateDoc(doc(authed(HOST), "bookings", "t_confirmed"), {
        status: "CANCELLED",
        cancelledBy: HOST,
        cancelReason: "STAY_CANCELLED",
      }),
    );
  });
});

// A pending request must not outlive the route that put it there, or revoking a
// link stops new asks but not a refresh of the one already sitting in the inbox.
describe("connectRequests (a route you no longer have)", () => {
  const SENDER = "routesender";
  const OWNER = "routeowner";
  const id = `${SENDER}_${OWNER}`;
  const asked = {
    from: SENDER,
    to: OWNER,
    fromName: "Sender",
    fromUsername: "",
    fromPhotoURL: null,
    toName: "",
    toPhotoURL: null,
    toUsername: "",
    portalId: "routeportal",
    createdAt: 0,
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", SENDER), { displayName: "Sender" });
      // Not searchable: the link is the only way in.
      await setDoc(doc(db, "users", OWNER), { displayName: "Owner" });
      await setDoc(doc(db, "portals", "routeportal"), {
        scope: "USER",
        ownerId: OWNER,
        ownerName: "Owner",
        ownerPhotoURL: null,
        createdAt: 0,
      });
      await setDoc(doc(db, "connectRequests", id), asked);
    });
  });

  it("can be re-sent while the link is live", async () => {
    await assertSucceeds(
      setDoc(doc(authed(SENDER), "connectRequests", id), {
        ...asked,
        createdAt: 1,
      }),
    );
  });

  it("cannot be refreshed once that link is revoked", async () => {
    await seed((db) => deleteDoc(doc(db, "portals", "routeportal")));
    await assertFails(
      setDoc(doc(authed(SENDER), "connectRequests", id), {
        ...asked,
        createdAt: 1,
      }),
    );
  });

  it("cannot be rewritten to claim a link that was never theirs", async () => {
    await seed((db) =>
      setDoc(doc(db, "portals", "someone-elses"), {
        scope: "USER",
        ownerId: "a-third-party",
        ownerName: "Other",
        ownerPhotoURL: null,
        createdAt: 0,
      }),
    );
    await assertFails(
      setDoc(doc(authed(SENDER), "connectRequests", id), {
        ...asked,
        portalId: "someone-elses",
      }),
    );
  });
});

// An untouched lapsed slot is still OPEN, so the rules have to refuse it.
describe("bookings (dates that have already gone)", () => {
  const HOST = "pastowner";
  const GUEST = "pastguest";

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", HOST), { displayName: "Host" });
      await setDoc(doc(db, "users", GUEST), { displayName: "Guest" });
      await setDoc(doc(db, "listings", "LPAST"), { ownerId: HOST });
      await setDoc(doc(db, "users", HOST, "friends", GUEST), { since: 0 });
      await setDoc(doc(db, "listings", "LPAST", "windows", "wgone"), {
        start: isoIn(-40),
        end: isoIn(-36),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
      });
      await setDoc(doc(db, "listings", "LPAST", "windows", "wsoon"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
      });
    });
  });

  const ask = (windowId: string, start: string, end: string) =>
    setDoc(doc(authed(GUEST), "bookings", `bp_${windowId}`), {
      listingId: "LPAST",
      ownerId: HOST,
      guestId: GUEST,
      windowId,
      start,
      end,
      status: "REQUESTED",
      cancelledBy: null,
      cancelReason: null,
      hiddenBy: [],
      createdAt: serverTimestamp(),
    });

  it("cannot ask for a slot whose nights have passed", async () => {
    await assertFails(ask("wgone", isoIn(-40), isoIn(-36)));
  });

  it("a live slot is unaffected", async () => {
    await assertSucceeds(ask("wsoon", isoIn(10), isoIn(14)));
  });
});

// Private notes about what you're looking for. Nothing else resolves them, so
// the only thing to prove is that the boundary is the owner.
describe("a carrier's STOP is the sender's to record", () => {
  const prefs = (uid: string) => ["users", uid, "settings", "prefs"] as const;

  beforeEach(async () => {
    await seed((db) =>
      setDoc(doc(db, ...prefs(OWNER)), {
        shareStaysWithFriends: false,
        notifySms: { bookingRequested: true },
        smsConsentNumber: "+15555550100",
      }),
    );
  });

  // The text check acts only while `smsStopped` stands, and while it stands
  // every send is refused before it is billed. A client able to SET the field
  // could alternate it with the success that clears it and spend a message a
  // round trip, which is why the guard has to live here and not in the trigger.
  it("nobody can tell kip their own number is blocked", async () => {
    const owner = authed(OWNER);
    await assertFails(
      setDoc(doc(owner, ...prefs(OWNER)), { smsStopped: true }, { merge: true }),
    );
  });

  it("but clearing it is how turning texts on works", async () => {
    await seed((db) =>
      setDoc(doc(db, ...prefs(OWNER)), { smsStopped: true }, { merge: true }),
    );
    const owner = authed(OWNER);
    await assertSucceeds(
      setDoc(
        doc(owner, ...prefs(OWNER)),
        { smsStopped: false, smsConsentAt: 1 },
        { merge: true },
      ),
    );
  });

  // `request.resource.data` is the document AFTER the write, so a merge that
  // never mentions the field still carries the stored value. Phrased as "may
  // not be true" rather than "may not become true", this refused every other
  // control in Settings the moment a block stood — including the one that
  // clears it.
  it("an unrelated setting still saves while a block stands", async () => {
    await seed((db) =>
      setDoc(doc(db, ...prefs(OWNER)), { smsStopped: true }, { merge: true }),
    );
    const owner = authed(OWNER);
    await assertSucceeds(
      setDoc(
        doc(owner, ...prefs(OWNER)),
        { shareStaysWithFriends: true },
        { merge: true },
      ),
    );
  });

  it("and asking for a check is not itself a way to claim a block", async () => {
    const owner = authed(OWNER);
    await assertSucceeds(
      setDoc(doc(owner, ...prefs(OWNER)), { smsProbeAt: 5 }, { merge: true }),
    );
    await assertFails(
      setDoc(
        doc(owner, ...prefs(OWNER)),
        { smsProbeAt: 6, smsStopped: true },
        { merge: true },
      ),
    );
  });
});

describe("saved searches", () => {
  const path = (uid: string) => ["users", uid, "searches", "s1"] as const;

  beforeEach(async () => {
    await seed((db) =>
      setDoc(doc(db, ...path(OWNER)), {
        label: "Lisbon in May",
        criteria: { start: null, end: null, near: null, radiusKm: 50 },
        lastSeenAt: 0,
        createdAt: 0,
      }),
    );
  });

  it("the owner reads, writes and removes their own", async () => {
    const owner = authed(OWNER);
    await assertSucceeds(getDoc(doc(owner, ...path(OWNER))));
    await assertSucceeds(
      updateDoc(doc(owner, ...path(OWNER)), { lastSeenAt: 1 }),
    );
    await assertSucceeds(
      setDoc(doc(owner, "users", OWNER, "searches", "s2"), { label: "Two" }),
    );
    await assertSucceeds(deleteDoc(doc(owner, ...path(OWNER))));
  });

  it("nobody else can read one, list them, or plant one", async () => {
    const stranger = authed(STRANGER);
    await assertFails(getDoc(doc(stranger, ...path(OWNER))));
    await assertFails(
      getDocs(collection(stranger, "users", OWNER, "searches")),
    );
    await assertFails(
      setDoc(doc(stranger, "users", OWNER, "searches", "planted"), {
        label: "x",
      }),
    );
    await assertFails(deleteDoc(doc(stranger, ...path(OWNER))));
  });

  it("a signed-out visitor gets nothing", async () => {
    await assertFails(getDoc(doc(anon(), ...path(OWNER))));
  });
});

// Who is staying somewhere is the guest's to give away, not the host's and not
// the slot's. The slot names only a booking; reading THAT is the permission.
describe("shared stays", () => {
  const HOST = "sshost";
  const GUEST = "ssguest";
  const THEIRFRIEND = "ssfriend";
  const HOSTFRIEND = "sshostfriend";

  const stay = {
    listingId: "LSS",
    ownerId: HOST,
    guestId: GUEST,
    windowId: "wss",
    start: isoIn(10),
    end: isoIn(14),
    status: "CONFIRMED",
    cancelledBy: null,
    cancelReason: null,
    createdAt: 0,
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LSS"), { ownerId: HOST });
      await setDoc(doc(db, "listings", "LSS", "windows", "wss"), {
        start: stay.start,
        end: stay.end,
        status: "BOOKED",
        autoAccept: false,
        details: "",
        bookingId: "bss",
      });
      await setDoc(doc(db, "bookings", "bss"), stay);
      // Both directions, as every friendship here is written.
      await setDoc(doc(db, "users", GUEST, "friends", THEIRFRIEND), {
        since: 0,
      });
      await setDoc(doc(db, "users", THEIRFRIEND, "friends", GUEST), {
        since: 0,
      });
      await setDoc(doc(db, "users", HOST, "friends", HOSTFRIEND), { since: 0 });
      await setDoc(doc(db, "users", HOSTFRIEND, "friends", HOST), { since: 0 });
      // Sharing is off by default, so every test below that expects a friend to
      // see the stay needs it turned ON explicitly.
      await setDoc(doc(db, "users", GUEST, "settings", "prefs"), {
        shareStaysWithFriends: true,
      });
    });
  });

  it("a friend of the guest can read the stay", async () => {
    await assertSucceeds(getDoc(doc(authed(THEIRFRIEND), "bookings", "bss")));
  });

  // The whole point of the swap: being able to see the SLOT is not being able
  // to see who is in it, and every friend of the host can see the slot.
  it("a friend of only the host cannot", async () => {
    await assertSucceeds(
      getDoc(doc(authed(HOSTFRIEND), "listings", "LSS", "windows", "wss")),
    );
    await assertFails(getDoc(doc(authed(HOSTFRIEND), "bookings", "bss")));
  });

  it("a stranger cannot", async () => {
    await assertFails(getDoc(doc(authed(STRANGER), "bookings", "bss")));
    await assertFails(getDoc(doc(anon(), "bookings", "bss")));
  });

  it("the two parties always can", async () => {
    await assertSucceeds(getDoc(doc(authed(GUEST), "bookings", "bss")));
    await assertSucceeds(getDoc(doc(authed(HOST), "bookings", "bss")));
  });

  it("switching sharing off closes it, and back on reopens it", async () => {
    await seed((db) =>
      setDoc(doc(db, "users", GUEST, "settings", "prefs"), {
        shareStaysWithFriends: false,
      }),
    );
    await assertFails(getDoc(doc(authed(THEIRFRIEND), "bookings", "bss")));
    await seed((db) =>
      setDoc(doc(db, "users", GUEST, "settings", "prefs"), {
        shareStaysWithFriends: true,
      }),
    );
    await assertSucceeds(getDoc(doc(authed(THEIRFRIEND), "bookings", "bss")));
  });

  // Absent prefs is the state of every account that predates this switch, and of
  // every one that has never opened Settings. It must read the same way as OFF,
  // or the default leaks precisely for the people who never chose it.
  it("never having touched the setting counts as not sharing", async () => {
    await seed((db) =>
      deleteDoc(doc(db, "users", GUEST, "settings", "prefs")),
    );
    await assertFails(getDoc(doc(authed(THEIRFRIEND), "bookings", "bss")));
  });

  // Where someone merely ASKED to go, or was turned down, stays between them.
  it("only a confirmed stay is shared, never a request or a cancellation", async () => {
    for (const status of ["REQUESTED", "CANCELLED"]) {
      await seed((db) =>
        setDoc(doc(db, "bookings", "bss"), { ...stay, status }),
      );
      await assertFails(getDoc(doc(authed(THEIRFRIEND), "bookings", "bss")));
    }
  });

  // The stays feed is one query, so it stands or falls whole.
  it("a friend can query their stays, and nobody else can", async () => {
    const stays = (db: Firestore) =>
      query(
        collection(db, "bookings"),
        where("guestId", "==", GUEST),
        where("status", "==", "CONFIRMED"),
      );
    await assertSucceeds(getDocs(stays(authed(THEIRFRIEND))));
    await assertFails(getDocs(stays(authed(HOSTFRIEND))));
  });

  // `fetchStaysOf` pins the status because it MUST, not for tidiness: without
  // it the query is refused outright, however readable every document in it is.
  // Pinned here so nobody "simplifies" that filter away and empties the feed.
  it("the same query without the status filter is refused", async () => {
    await assertFails(
      getDocs(
        query(collection(authed(THEIRFRIEND), "bookings"), where("guestId", "==", GUEST)),
      ),
    );
  });

  // The guest's own trips listener is that same under-constrained query, and it
  // still works — the first clause matches before anything unpinned is read.
  it("the guest's own trips query is unaffected", async () => {
    await assertSucceeds(
      getDocs(
        query(collection(authed(GUEST), "bookings"), where("guestId", "==", GUEST)),
      ),
    );
  });

  // A pointer can't be forged into a friendship, and the friend edge is the
  // thing being checked — so planting one in your own list proves nothing.
  it("claiming them as a friend on your own side is not enough", async () => {
    await seed((db) =>
      setDoc(doc(db, "users", STRANGER, "friends", GUEST), { since: 0 }),
    );
    await assertFails(getDoc(doc(authed(STRANGER), "bookings", "bss")));
  });
});

// The rules above are checked with hand-built writes. These mirror what
// `src/lib/` ACTUALLY sends, shape for shape, because the two can drift and the
// stays feed already proved a query can be refused for what it omits rather
// than for what it asks — a failure no rule test of the document would catch.
describe("the calls the client really makes", () => {
  const HOST = "cchost";
  const GUEST = "ccguest";
  const WINDOW = "ccw";

  const booking = {
    listingId: "LCC",
    ownerId: HOST,
    guestId: GUEST,
    windowId: WINDOW,
    start: isoIn(10),
    end: isoIn(14),
    status: "CONFIRMED",
    cancelledBy: null,
    cancelReason: null,
    createdAt: serverTimestamp(),
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LCC"), { ownerId: HOST });
      await setDoc(doc(db, "users", HOST, "friends", GUEST), { since: 0 });
      await setDoc(doc(db, "users", GUEST, "friends", HOST), { since: 0 });
      await setDoc(doc(db, "listings", "LCC", "windows", WINDOW), {
        start: booking.start,
        end: booking.end,
        status: "BOOKED",
        autoAccept: false,
        details: "",
        bookingId: "ccb",
      });
      await setDoc(doc(db, "bookings", "ccb"), booking);
    });
  });

  // `cancelBookingAsGuest` — the release clause reads the guest off the booking
  // now, so this is the one that would strand a guest unable to call off a stay.
  it("a guest cancels a confirmed stay and releases the slot", async () => {
    const db = authed(GUEST);
    const batch = writeBatch(db);
    batch.update(doc(db, "bookings", "ccb"), {
      status: "CANCELLED",
      cancelledBy: GUEST,
      cancelReason: "STAY_CANCELLED",
    });
    batch.update(doc(db, "listings", "LCC", "windows", WINDOW), {
      status: "OPEN",
      bookingId: null,
    });
    await assertSucceeds(batch.commit());
  });

  it("someone else's guest cannot release the slot", async () => {
    await assertFails(
      updateDoc(doc(authed(STRANGER), "listings", "LCC", "windows", WINDOW), {
        status: "OPEN",
        bookingId: null,
      }),
    );
  });

  // `cancelBookingAsOwner` / `declineBooking` — the host reopens it instead.
  it("the host cancels a confirmed stay and reopens the slot", async () => {
    const db = authed(HOST);
    const batch = writeBatch(db);
    batch.update(doc(db, "bookings", "ccb"), {
      status: "CANCELLED",
      cancelledBy: HOST,
      cancelReason: "STAY_CANCELLED",
    });
    batch.update(doc(db, "listings", "LCC", "windows", WINDOW), {
      status: "OPEN",
      bookingId: null,
    });
    await assertSucceeds(batch.commit());
  });

  it("watchIncomingBookings reads every stay against my places", async () => {
    await assertSucceeds(
      getDocs(
        query(collection(authed(HOST), "bookings"), where("ownerId", "==", HOST)),
      ),
    );
  });

  it("fetchMyBookingsWith reads my own asks to one host", async () => {
    await assertSucceeds(
      getDocs(
        query(
          collection(authed(GUEST), "bookings"),
          where("guestId", "==", GUEST),
          where("ownerId", "==", HOST),
        ),
      ),
    );
  });

  // `heldWindowIds` on the portal page: a visitor has to find which slots they
  // hold from their own bookings, the slot no longer naming them.
  it("heldWindowIds reads my own bookings on one listing", async () => {
    await assertSucceeds(
      getDocs(
        query(
          collection(authed(GUEST), "bookings"),
          where("guestId", "==", GUEST),
          where("listingId", "==", "LCC"),
        ),
      ),
    );
  });

  // `addWindow` writes no bookingId at all, and the create rule reads it as
  // absent-means-null. A stricter `== null` on a missing key would refuse this.
  it("addWindow's write, which omits bookingId entirely, is accepted", async () => {
    await assertSucceeds(
      setDoc(doc(authed(HOST), "listings", "LCC", "windows", "ccnew"), {
        start: isoIn(40),
        end: isoIn(44),
        status: "OPEN",
        autoAccept: false,
        details: "",
        createdAt: 0,
      }),
    );
  });

  // `areFriends` on the portal page, and the ONE that decides whether the
  // "Ask to be friends" button is ever drawn. The rule reads path variables
  // only, never `resource.data`, so an edge that isn't there answers "no"
  // instead of throwing — which is what `connectRequests` does, and why this is
  // pinned rather than assumed. Refusing here would reject the whole
  // `Promise.all`, leave `standing` null forever and strand the control on
  // `unknown` for exactly the visitors who are NOT friends yet.
  it("areFriends answers no for an edge that doesn't exist", async () => {
    await assertSucceeds(
      getDoc(doc(authed(GUEST), "users", GUEST, "friends", STRANGER)),
    );
  });

  it("areFriends answers yes for an edge that does", async () => {
    await assertSucceeds(
      getDoc(doc(authed(GUEST), "users", GUEST, "friends", HOST)),
    );
  });

  // Only ever your own side, so nobody can probe someone else's circle.
  it("nobody reads a friend edge they are not part of", async () => {
    await assertFails(
      getDoc(doc(authed(STRANGER), "users", GUEST, "friends", HOST)),
    );
  });

  // `requestBooking`, non-auto path: the ask alone, leaving the slot open.
  it("a friend's plain request touches no slot", async () => {
    await seed((db) =>
      setDoc(doc(db, "listings", "LCC", "windows", "ccopen"), {
        start: isoIn(50),
        end: isoIn(54),
        status: "OPEN",
        autoAccept: false,
        details: "",
      }),
    );
    await assertSucceeds(
      setDoc(doc(authed(GUEST), "bookings", "ccask"), {
        ...booking,
        windowId: "ccopen",
        start: isoIn(50),
        end: isoIn(54),
        status: "REQUESTED",
      }),
    );
  });
});

// Write-only diagnostics: any signed-in caller may add one, nobody may read any
// back, and the shape is pinned so one crafted write can't be an arbitrary blob.
describe("debug events", () => {
  const event = (uid: string) => ({
    uid,
    kind: "portal-ask",
    detail: '{"reason":"stalled"}',
    at: serverTimestamp(),
    expires: Timestamp.fromMillis(Date.now() + 7 * 86_400_000),
  });

  it("a signed-in caller records their own event", async () => {
    await assertSucceeds(
      addDoc(collection(authed(STRANGER), "debug"), event(STRANGER)),
    );
  });

  // The population this exists to diagnose is anonymous for most of the flow.
  it("an anonymous visitor records one too", async () => {
    await assertSucceeds(
      addDoc(collection(authed("anon-visitor"), "debug"), event("anon-visitor")),
    );
  });

  it("nobody records one in another user's name", async () => {
    await assertFails(
      addDoc(collection(authed(STRANGER), "debug"), event(OWNER)),
    );
  });

  it("signed out records nothing", async () => {
    await assertFails(addDoc(collection(anon(), "debug"), event(STRANGER)));
  });

  // The cap is what bounds one write, so it is the whole abuse story.
  it("an oversized detail is refused", async () => {
    await assertFails(
      addDoc(collection(authed(STRANGER), "debug"), {
        ...event(STRANGER),
        detail: "x".repeat(2001),
      }),
    );
  });

  it("an extra field is refused", async () => {
    await assertFails(
      addDoc(collection(authed(STRANGER), "debug"), {
        ...event(STRANGER),
        note: "smuggled",
      }),
    );
  });

  // Unforgeable, or an event could be lodged as having happened at any time.
  it("a client-chosen timestamp is refused", async () => {
    await assertFails(
      addDoc(collection(authed(STRANGER), "debug"), {
        ...event(STRANGER),
        at: Timestamp.fromMillis(0),
      }),
    );
  });

  // TTL is the only thing bounding the pile, so an expiry far out defeats it.
  it("an expiry beyond the retention window is refused", async () => {
    await assertFails(
      addDoc(collection(authed(STRANGER), "debug"), {
        ...event(STRANGER),
        expires: Timestamp.fromMillis(Date.now() + 30 * 86_400_000),
      }),
    );
  });

  // The other end of the same bound: born expired, swept before anyone reads it.
  it("an expiry already in the past is refused", async () => {
    await assertFails(
      addDoc(collection(authed(STRANGER), "debug"), {
        ...event(STRANGER),
        expires: Timestamp.fromMillis(Date.now() - 86_400_000),
      }),
    );
  });

  // Nothing reads these back, which is what keeps them from being a channel to
  // a person — the distinction from the `mail` collection this schema refused.
  it("nobody reads one back, including its author", async () => {
    await seed((db) =>
      setDoc(doc(db, "debug", "d1"), { ...event(STRANGER), at: Timestamp.now() }),
    );
    await assertFails(getDoc(doc(authed(STRANGER), "debug", "d1")));
    await assertFails(getDocs(collection(authed(STRANGER), "debug")));
  });

  it("nobody edits or removes one", async () => {
    await seed((db) =>
      setDoc(doc(db, "debug", "d2"), { ...event(STRANGER), at: Timestamp.now() }),
    );
    await assertFails(updateDoc(doc(authed(STRANGER), "debug", "d2"), { kind: "x" }));
    await assertFails(deleteDoc(doc(authed(STRANGER), "debug", "d2")));
  });
});

// Prose somebody sits down and read, so the population `debug` accepts is
// exactly the population this refuses.
describe("feedback", () => {
  const report = (uid: string) => ({
    uid,
    text: "the room page is blank",
    at: serverTimestamp(),
  });

  it("a credentialed account files a report", async () => {
    await assertSucceeds(
      addDoc(collection(credentialed(STRANGER), "feedback"), report(STRANGER)),
    );
  });

  // The doors must agree with the handle-claim gate: all three prove themselves.
  it("a phone credential files one too", async () => {
    await assertSucceeds(
      addDoc(collection(phoned(STRANGER), "feedback"), report(STRANGER)),
    );
  });

  // A ticket costs one page load.
  it("an anonymous participant cannot", async () => {
    await assertFails(
      addDoc(collection(authed(STRANGER), "feedback"), report(STRANGER)),
    );
  });

  // Firebase verifies no password signup, and the web API key is public.
  it("an unverified address cannot, nor can a signed-out caller", async () => {
    await assertFails(
      addDoc(collection(unverified(STRANGER), "feedback"), report(STRANGER)),
    );
    await assertFails(
      addDoc(collection(anon(), "feedback"), report(STRANGER)),
    );
  });

  it("nobody files under someone else's name", async () => {
    await assertFails(
      addDoc(collection(credentialed(STRANGER), "feedback"), report(OWNER)),
    );
  });

  it("the shape is pinned", async () => {
    const from = (extra: object) =>
      addDoc(collection(credentialed(STRANGER), "feedback"), {
        ...report(STRANGER),
        ...extra,
      });
    await assertFails(from({ text: "" }));
    await assertFails(from({ text: "x".repeat(2001) }));
    await assertFails(from({ extra: "smuggled" }));
    await assertFails(from({ at: Timestamp.fromMillis(Date.now() - 60_000) }));
  });

  // Not even its author: a report is written, not held. Reading is the
  // operator's, and the author gets no copy back.
  it("nobody reads, edits or deletes one, its author included", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "feedback", "f1"), {
        uid: STRANGER,
        text: "already filed",
        at: serverTimestamp(),
      });
    });
    await assertFails(getDoc(doc(credentialed(STRANGER), "feedback", "f1")));
    await assertFails(getDocs(collection(credentialed(STRANGER), "feedback")));
    await assertFails(
      updateDoc(doc(credentialed(STRANGER), "feedback", "f1"), { text: "no" }),
    );
    await assertFails(deleteDoc(doc(credentialed(STRANGER), "feedback", "f1")));
  });

  it("the operator reads them all and clears them", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "feedback", "f1"), {
        uid: STRANGER,
        text: "already filed",
        at: serverTimestamp(),
      });
    });
    await assertSucceeds(getDocs(collection(operator(OWNER), "feedback")));
    await assertSucceeds(getDoc(doc(operator(OWNER), "feedback", "f1")));
    // Still nothing edits one, the operator included.
    await assertFails(
      updateDoc(doc(operator(OWNER), "feedback", "f1"), { text: "no" }),
    );
    await assertSucceeds(deleteDoc(doc(operator(OWNER), "feedback", "f1")));
  });

  // The claim is the whole test: an account without it is refused however
  // credentialed it is, and a missing claim must answer rather than error.
  it("a credentialed account without the claim reads nothing", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "feedback", "f1"), {
        uid: STRANGER,
        text: "already filed",
        at: serverTimestamp(),
      });
    });
    await assertFails(getDocs(collection(credentialed(OWNER), "feedback")));
    await assertFails(deleteDoc(doc(credentialed(OWNER), "feedback", "f1")));
  });
});


// Each of these was a write the rules accepted until they didn't: proved against
// the emulator first, then closed.
describe("portals keep their owner, scope and room", () => {
  const MALLORY = "pmallory";
  const VICTIM = "pvictim";
  const own = { ...portal, ownerId: MALLORY, ownerName: "Mallory" };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", MALLORY), { displayName: "Mallory" });
      await setDoc(doc(db, "users", VICTIM), { displayName: "Victim" });
      await setDoc(doc(db, "users", OWNER), { displayName: "Owner" });
      await setDoc(doc(db, "portals", "pm"), own);
    });
  });

  // Then naming it as `portalId` reached a victim who is not searchable.
  it("cannot be handed to someone else", async () => {
    await assertFails(
      updateDoc(doc(authed(MALLORY), "portals", "pm"), { ownerId: VICTIM }),
    );
    await assertFails(
      setDoc(
        doc(authed(MALLORY), "connectRequests", `${MALLORY}_${VICTIM}`),
        { ...request, from: MALLORY, to: VICTIM, fromName: "Mallory", fromUsername: "", portalId: "pm" },
      ),
    );
  });

  it("cannot change scope or the room it names", async () => {
    await assertFails(
      updateDoc(doc(authed(MALLORY), "portals", "pm"), { scope: "USER" }),
    );
    await assertFails(
      updateDoc(doc(authed(MALLORY), "portals", "pm"), { listingId: "L2" }),
    );
  });

  // The visitor can't read the owner's profile, so they can't check this copy.
  it("carries the owner's real name and photo, at birth and after", async () => {
    await assertFails(
      setDoc(doc(authed(MALLORY), "portals", "pm2"), {
        ...own,
        ownerName: "kip Support",
      }),
    );
    await assertFails(
      setDoc(doc(authed(MALLORY), "portals", "pm3"), {
        ...own,
        ownerPhotoURL: "https://example.com/pixel.gif",
      }),
    );
    await assertFails(
      updateDoc(doc(authed(MALLORY), "portals", "pm"), {
        ownerName: "kip Support",
      }),
    );
  });

  // `propagateProfile` writes the profile first, then this.
  it("a rename propagates once the profile carries it", async () => {
    await seed((db) =>
      setDoc(doc(db, "users", MALLORY), { displayName: "Mal", photoURL: null }),
    );
    await assertSucceeds(
      setDoc(
        doc(authed(MALLORY), "portals", "pm"),
        { ownerName: "Mal", ownerPhotoURL: null },
        { merge: true },
      ),
    );
  });

  // `publishListingPortal` and `publishSlotPortal`, shape for shape — the slot
  // one against a held slot, whose status and holder must pass untouched.
  it("publishing a room or a date link still goes", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LM"), { ownerId: MALLORY, publicPortalId: null });
      await setDoc(doc(db, "listings", "LM", "windows", "wm"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "BOOKED",
        autoAccept: false,
        details: "",
        bookingId: "someone",
        publicPortalId: null,
      });
    });
    const db = authed(MALLORY);
    const room = writeBatch(db);
    room.set(doc(db, "portals", "pnew"), {
      scope: "LISTING",
      ownerId: MALLORY,
      ownerName: "Mallory",
      ownerPhotoURL: null,
      createdAt: serverTimestamp(),
      listingId: "LM",
    });
    room.update(doc(db, "listings", "LM"), { publicPortalId: "pnew" });
    await assertSucceeds(room.commit());

    const dates = writeBatch(db);
    dates.set(doc(db, "portals", "pslot"), {
      scope: "SLOT",
      ownerId: MALLORY,
      ownerName: "Mallory",
      ownerPhotoURL: null,
      createdAt: serverTimestamp(),
      listings: slotPortal.listings,
    });
    dates.update(doc(db, "listings", "LM", "windows", "wm"), { publicPortalId: "pslot" });
    await assertSucceeds(dates.commit());
  });

  // `propagateListing` rewrites the slot link's room copy.
  it("a slot link's room copy can still be refreshed", async () => {
    await seed((db) =>
      setDoc(doc(db, "portals", "ps"), { ...slotPortal, ownerId: MALLORY, ownerName: "Mallory" }),
    );
    await assertSucceeds(
      updateDoc(doc(authed(MALLORY), "portals", "ps"), {
        listings: [{ ...slotPortal.listings[0], title: "Sunnier room" }],
      }),
    );
  });
});

describe("a listing keeps its owner", () => {
  beforeEach(async () => {
    await seed((db) => setDoc(doc(db, "listings", "LO"), { ownerId: OWNER, title: "A" }));
  });

  it("cannot be given away", async () => {
    await assertFails(
      updateDoc(doc(authed(OWNER), "listings", "LO"), { ownerId: STRANGER }),
    );
  });

  it("still edits", async () => {
    await assertSucceeds(
      updateDoc(doc(authed(OWNER), "listings", "LO"), { title: "B" }),
    );
  });
});

describe("a booking is born clean", () => {
  const GUEST = "bcguest";
  const ask = () => ({
    listingId: "LBC",
    ownerId: OWNER,
    guestId: GUEST,
    windowId: "wbc",
    start: isoIn(10),
    end: isoIn(14),
    status: "REQUESTED",
    cancelledBy: null,
    cancelReason: null,
    createdAt: serverTimestamp(),
  });

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LBC"), { ownerId: OWNER });
      await setDoc(doc(db, "users", OWNER, "friends", GUEST), { since: 0 });
      await setDoc(doc(db, "listings", "LBC", "windows", "wbc"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
      });
    });
  });

  it("the client's own shape is accepted", async () => {
    await assertSucceeds(addDoc(collection(authed(GUEST), "bookings"), ask()));
  });

  it("cannot be lodged already hidden from the host", async () => {
    await assertFails(
      addDoc(collection(authed(GUEST), "bookings"), { ...ask(), hiddenBy: [OWNER] }),
    );
  });

  it("cannot be backdated", async () => {
    await assertFails(
      addDoc(collection(authed(GUEST), "bookings"), {
        ...ask(),
        createdAt: Timestamp.fromMillis(0),
      }),
    );
  });

  it("cannot carry fields a booking doesn't have", async () => {
    await assertFails(
      addDoc(collection(authed(GUEST), "bookings"), { ...ask(), guestName: "kip Support" }),
    );
  });
});

describe("a booking's status and who ended it", () => {
  const GUEST = "bsguest";
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "bookings", "bs1"), {
        listingId: "LBS",
        ownerId: OWNER,
        guestId: GUEST,
        windowId: "wbs",
        start: isoIn(10),
        end: isoIn(14),
        status: "REQUESTED",
        cancelledBy: null,
        cancelReason: null,
      });
    });
  });

  it("status is one of the three", async () => {
    await assertFails(
      updateDoc(doc(authed(OWNER), "bookings", "bs1"), { status: "PAUSED" }),
    );
  });

  it("a cancel says who and why", async () => {
    await assertFails(
      updateDoc(doc(authed(GUEST), "bookings", "bs1"), { status: "CANCELLED" }),
    );
    await assertFails(
      updateDoc(doc(authed(GUEST), "bookings", "bs1"), {
        status: "CANCELLED",
        cancelledBy: GUEST,
      }),
    );
    await assertFails(
      updateDoc(doc(authed(GUEST), "bookings", "bs1"), {
        status: "CANCELLED",
        cancelledBy: GUEST,
        cancelReason: "BORED",
      }),
    );
    await assertSucceeds(
      updateDoc(doc(authed(GUEST), "bookings", "bs1"), {
        status: "CANCELLED",
        cancelledBy: GUEST,
        cancelReason: "WITHDRAWN",
      }),
    );
  });
});

describe("one handle per account", () => {
  const claimBatch = (db: Firestore, uid: string, handle: string) => {
    const batch = writeBatch(db);
    batch.set(doc(db, "usernames", handle), { uid });
    batch.set(doc(db, "users", uid), { username: handle, searchable: true }, { merge: true });
    return batch.commit();
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", "h1"), { displayName: "H", username: "first_h" });
      await setDoc(doc(db, "usernames", "first_h"), { uid: "h1" });
      await setDoc(doc(db, "users", "h2"), { displayName: "H2" });
    });
  });

  it("an account with a handle cannot park another", async () => {
    await assertFails(
      setDoc(doc(credentialed("h1"), "usernames", "second_h"), { uid: "h1" }),
    );
    await assertFails(claimBatch(credentialed("h1"), "h1", "second_h"));
  });

  it("a handle never changes once set", async () => {
    await seed((db) => setDoc(doc(db, "usernames", "second_h"), { uid: "h1" }));
    await assertFails(
      setDoc(doc(authed("h1"), "users", "h1"), { username: "second_h" }, { merge: true }),
    );
  });

  // Registry entries raced ahead of the profile used to be free: every one
  // passed while the profile still read empty.
  it("a registry entry alone is refused — it travels with the profile", async () => {
    await assertFails(
      setDoc(doc(credentialed("h2"), "usernames", "fresh_h"), { uid: "h2" }),
    );
  });

  it("claimUsername's batch works, and so does retrying it", async () => {
    await assertSucceeds(claimBatch(credentialed("h2"), "h2", "fresh_h"));
    await assertSucceeds(claimBatch(credentialed("h2"), "h2", "fresh_h"));
  });
});

describe("a slot moves with its booking", () => {
  const GUEST = "smguest";
  const base = {
    listingId: "LSM",
    ownerId: OWNER,
    guestId: GUEST,
    windowId: "wsm",
    start: isoIn(10),
    end: isoIn(14),
    cancelledBy: null,
    cancelReason: null,
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LSM"), { ownerId: OWNER });
      await setDoc(doc(db, "listings", "LSM", "windows", "wsm"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "BOOKED",
        autoAccept: false,
        details: "",
        bookingId: "smb",
      });
      await setDoc(doc(db, "bookings", "smb"), { ...base, status: "CONFIRMED" });
      await setDoc(doc(db, "listings", "LSM", "windows", "wopen"), {
        start: isoIn(20),
        end: isoIn(24),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
      });
      await setDoc(doc(db, "bookings", "smask"), {
        ...base,
        windowId: "wopen",
        start: isoIn(20),
        end: isoIn(24),
        status: "REQUESTED",
      });
    });
  });

  // Otherwise the stay stays CONFIRMED on a slot that reads free, and the next
  // guest is confirmed onto the same nights.
  it("the guest cannot free the slot and keep the stay", async () => {
    await assertFails(
      updateDoc(doc(authed(GUEST), "listings", "LSM", "windows", "wsm"), {
        status: "OPEN",
        bookingId: null,
      }),
    );
  });

  it("nor can the host", async () => {
    await assertFails(
      updateDoc(doc(authed(OWNER), "listings", "LSM", "windows", "wsm"), {
        status: "OPEN",
        bookingId: null,
      }),
    );
  });

  it("the host cannot mark a slot taken by an ask nobody confirmed", async () => {
    await assertFails(
      updateDoc(doc(authed(OWNER), "listings", "LSM", "windows", "wopen"), {
        status: "BOOKED",
        bookingId: "smask",
      }),
    );
  });

  it("a slot's status is OPEN or BOOKED", async () => {
    await assertFails(
      updateDoc(doc(authed(OWNER), "listings", "LSM", "windows", "wopen"), {
        status: "HIDDEN",
      }),
    );
  });
});

describe("connect requests carry only what's true", () => {
  const SENDER = "crsender";
  const TARGET = "crtarget";
  const ask = {
    from: SENDER,
    to: TARGET,
    fromName: "Sender",
    fromUsername: "",
    fromPhotoURL: null,
    toName: "Target",
    toUsername: "target_h",
    toPhotoURL: null,
    portalId: null,
    createdAt: 0,
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", SENDER), { displayName: "Sender" });
      await setDoc(doc(db, "users", TARGET), {
        displayName: "Target",
        username: "target_h",
        searchable: true,
      });
      await setDoc(doc(db, "portals", "someone_elses"), { ...portal, ownerId: "other" });
      await setDoc(doc(db, "bookings", "unrelated"), {
        listingId: "LX",
        ownerId: "other",
        guestId: SENDER,
        windowId: "wx",
        start: isoIn(1),
        end: isoIn(3),
        status: "CONFIRMED",
      });
    });
  });

  const send = (fields: Record<string, unknown>) =>
    setDoc(doc(authed(SENDER), "connectRequests", `${SENDER}_${TARGET}`), {
      ...ask,
      ...fields,
    });

  it("a plain ask to a searchable person still goes", async () => {
    await assertSucceeds(send({}));
  });

  it("the photo is the sender's real one", async () => {
    await assertFails(send({ fromPhotoURL: "https://example.com/pixel.gif" }));
  });

  it("cannot claim it came through a link that isn't theirs", async () => {
    await assertFails(send({ portalId: "someone_elses" }));
  });

  it("cannot claim a stay the two never shared", async () => {
    await assertFails(send({ bookingId: "unrelated" }));
  });
});

describe("your own friends list only holds people who asked", () => {
  const ASKER = "flasker";
  const ME = "flme";
  const asked = {
    from: ASKER,
    to: ME,
    fromName: "Asker",
    fromUsername: "",
    fromPhotoURL: null,
    toName: "",
    toUsername: "",
    toPhotoURL: null,
    portalId: null,
    createdAt: 0,
  };

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", ME), { displayName: "Me" });
      await setDoc(doc(db, "users", ASKER), { displayName: "Asker" });
      await setDoc(doc(db, "connectRequests", `${ASKER}_${ME}`), asked);
    });
  });

  it("cannot plant anyone without an ask", async () => {
    await assertFails(
      setDoc(doc(authed(ME), "users", ME, "friends", "rando"), {
        displayName: "Rando",
        username: "",
        photoURL: null,
        since: serverTimestamp(),
      }),
    );
  });

  it("cannot rename the asker on the way in", async () => {
    await assertFails(
      setDoc(doc(authed(ME), "users", ME, "friends", ASKER), {
        displayName: "kip Support",
        username: "",
        photoURL: null,
        since: serverTimestamp(),
      }),
    );
  });

  // acceptRequest, shape for shape.
  it("the accept batch goes through", async () => {
    const db = authed(ME);
    const batch = writeBatch(db);
    batch.set(doc(db, "users", ME, "friends", ASKER), {
      username: "",
      displayName: "Asker",
      photoURL: null,
      since: serverTimestamp(),
    });
    batch.set(doc(db, "users", ASKER, "friends", ME), {
      username: "",
      displayName: "Me",
      photoURL: null,
      since: serverTimestamp(),
    });
    batch.delete(doc(db, "connectRequests", `${ASKER}_${ME}`));
    await assertSucceeds(batch.commit());
  });
});

describe("an ask stops showing the host who asked once its dates pass", () => {
  const HOST = "stalehost";
  const GUEST = "staleguest";

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", GUEST), { displayName: "Guest" });
      await setDoc(doc(db, "bookings", "stale"), {
        listingId: "LST",
        ownerId: HOST,
        guestId: GUEST,
        windowId: "wst",
        start: isoIn(-30),
        end: isoIn(-25),
        status: "REQUESTED",
      });
      await setDoc(doc(db, "users", GUEST, "knownBy", HOST), { bookingId: "stale" });
    });
  });

  it("an ask whose nights are gone no longer lets the host look", async () => {
    await assertFails(getDoc(doc(authed(HOST), "users", GUEST)));
  });
});

describe("profiles and settings have no delete verb", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", "nd1"), { displayName: "N" });
      await setDoc(doc(db, "users", "nd1", "settings", "prefs"), { shareStaysWithFriends: false });
    });
  });

  it("the owner cannot delete either", async () => {
    await assertFails(deleteDoc(doc(authed("nd1"), "users", "nd1")));
    await assertFails(deleteDoc(doc(authed("nd1"), "users", "nd1", "settings", "prefs")));
  });
});

// A share-link ask is the costliest write in kip: every grant check it can make,
// against links that all exist, lands on exactly Firestore's 10-lookup cap for a
// single-document write. Anything added before the portal branch breaks this.
describe("a share-link ask at the lookup ceiling", () => {
  const VISITOR = "ceilvisitor";
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "LCE"), { ownerId: OWNER, publicPortalId: "pl" });
      await setDoc(doc(db, "listings", "LCE", "windows", "wce"), {
        start: isoIn(10),
        end: isoIn(14),
        status: "OPEN",
        autoAccept: false,
        details: "",
        bookingId: null,
        publicPortalId: "pw",
      });
      await setDoc(doc(db, "users", OWNER, "settings", "prefs"), { profilePortalId: "pu" });
      await setDoc(doc(db, "portals", "pw"), { ...portal, scope: "SLOT" });
      await setDoc(doc(db, "portals", "pl"), { ...portal, listingId: "LCE" });
      await setDoc(doc(db, "portals", "pu"), { ...portal, scope: "USER" });
      await setDoc(doc(db, "portals", "pu", "grants", VISITOR), { expires: new Date() });
    });
  });

  it("still passes through the profile link, the last one checked", async () => {
    await assertSucceeds(
      addDoc(collection(authed(VISITOR), "bookings"), {
        listingId: "LCE",
        ownerId: OWNER,
        guestId: VISITOR,
        windowId: "wce",
        start: isoIn(10),
        end: isoIn(14),
        status: "REQUESTED",
        cancelledBy: null,
        cancelReason: null,
        createdAt: serverTimestamp(),
      }),
    );
  });
});

// A house with two rooms. `back` carries a room link; `front` does not unless a
// test gives it one. Every room's dates sit in the place's one `windows`
// subcollection, told apart by `roomId`.
describe("rooms in a place", () => {
  const VISITOR = "roomvisitor";
  const FRIEND = "roomfriend";
  const roomPortal = {
    scope: "ROOM",
    ownerId: OWNER,
    ownerName: "Owner",
    ownerPhotoURL: null,
    listingId: "H1",
    roomId: "back",
    room: {
      name: "Back bedroom",
      note: "",
      photos: [],
      houseTitle: "The house",
      houseType: "HOUSE",
      locationLabel: "Brooklyn, NY",
    },
    createdAt: 0,
  };
  const room = (name: string, order: number, publicPortalId: string | null) => ({
    name,
    note: "",
    photos: [],
    publicPortalId,
    order,
  });
  const dates = (roomId: string | null, from: number) => ({
    start: isoIn(from),
    end: isoIn(from + 4),
    status: "OPEN",
    autoAccept: false,
    details: "",
    roomId,
    bookingId: null,
    publicPortalId: null,
  });
  const ask = (windowId: string, from: number) => ({
    listingId: "H1",
    ownerId: OWNER,
    guestId: VISITOR,
    windowId,
    start: isoIn(from),
    end: isoIn(from + 4),
    status: "REQUESTED",
    cancelledBy: null,
    cancelReason: null,
    createdAt: serverTimestamp(),
  });
  const grant = (db: Firestore, token: string, uid: string) =>
    setDoc(doc(db, "portals", token, "grants", uid), { expires: new Date() });
  const windowsOf = (db: Firestore) => collection(db, "listings", "H1", "windows");
  const openIn = (db: Firestore, roomId: string) =>
    query(windowsOf(db), where("roomId", "==", roomId), where("status", "==", "OPEN"));

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "users", OWNER), { displayName: "Owner" });
      await setDoc(doc(db, "listings", "H1"), {
        ownerId: OWNER,
        title: "The house",
        type: "HOUSE",
        publicPortalId: null,
        rooms: {
          back: room("Back bedroom", 0, "pr"),
          front: room("Front bedroom", 1, null),
        },
      });
      await setDoc(doc(db, "portals", "pr"), roomPortal);
      await setDoc(doc(db, "listings", "H1", "windows", "wBack"), dates("back", 10));
      await setDoc(doc(db, "listings", "H1", "windows", "wBack2"), dates("back", 20));
      await setDoc(doc(db, "listings", "H1", "windows", "wFront"), dates("front", 10));
      await setDoc(doc(db, "listings", "H1", "windows", "wWhole"), dates(null, 30));
    });
  });

  describe("dates name a real room, for good", () => {
    const fresh = (roomId: string | null) => ({ ...dates(roomId, 50), createdAt: serverTimestamp() });

    it("the whole place, or a room the place has, can be offered", async () => {
      const db = authed(OWNER);
      await assertSucceeds(setDoc(doc(windowsOf(db), "n1"), fresh(null)));
      await assertSucceeds(setDoc(doc(windowsOf(db), "n2"), fresh("front")));
      const { roomId: _dropped, ...legacy } = fresh(null);
      await assertSucceeds(setDoc(doc(windowsOf(db), "n3"), legacy));
    });

    it("a room the place does not have is refused", async () => {
      await assertFails(setDoc(doc(windowsOf(authed(OWNER)), "n4"), fresh("attic")));
    });

    it("a place with no rooms can only offer itself", async () => {
      await seed((db) => setDoc(doc(db, "listings", "plain"), { ownerId: OWNER }));
      const plain = collection(authed(OWNER), "listings", "plain", "windows");
      await assertFails(setDoc(doc(plain, "n5"), fresh("back")));
      await assertSucceeds(setDoc(doc(plain, "n6"), fresh(null)));
    });

    it("the room can never change, though the notes still can", async () => {
      const db = authed(OWNER);
      await assertFails(updateDoc(doc(windowsOf(db), "wBack"), { roomId: "front" }));
      await assertFails(updateDoc(doc(windowsOf(db), "wBack"), { roomId: null }));
      await assertFails(updateDoc(doc(windowsOf(db), "wWhole"), { roomId: "back" }));
      await assertSucceeds(updateDoc(doc(windowsOf(db), "wBack"), { details: "Fresh sheets" }));
      await assertSucceeds(updateDoc(doc(windowsOf(db), "wWhole"), { details: "All of it" }));
    });

    // `addRoomWindows`, shape for shape.
    it("the same dates go into several rooms in one commit", async () => {
      const db = authed(OWNER);
      const batch = writeBatch(db);
      batch.set(doc(windowsOf(db)), fresh("back"));
      batch.set(doc(windowsOf(db)), fresh("front"));
      await assertSucceeds(batch.commit());
    });
  });

  describe("a room link", () => {
    // `publishRoomPortal`, shape for shape.
    it("is minted by the owner alongside the room's token", async () => {
      const db = authed(OWNER);
      const batch = writeBatch(db);
      batch.delete(doc(db, "portals", "pr"));
      batch.set(doc(db, "portals", "pr2"), { ...roomPortal, createdAt: serverTimestamp() });
      batch.update(doc(db, "listings", "H1"), { "rooms.back.publicPortalId": "pr2" });
      await assertSucceeds(batch.commit());
    });

    it("cannot be minted in someone else's name", async () => {
      await assertFails(setDoc(doc(authed("attacker"), "portals", "prx"), roomPortal));
    });

    it("keeps its place, room and scope, while its copy refreshes", async () => {
      const mine = doc(authed(OWNER), "portals", "pr");
      await assertFails(updateDoc(mine, { roomId: "front" }));
      await assertFails(updateDoc(mine, { listingId: "H2" }));
      await assertFails(updateDoc(mine, { scope: "LISTING" }));
      await assertSucceeds(
        updateDoc(mine, { room: { ...roomPortal.room, name: "Garden room" } }),
      );
      await assertFails(
        updateDoc(doc(authed("attacker"), "portals", "pr"), {
          room: { ...roomPortal.room, name: "Mine now" },
        }),
      );
    });

    it("only the owner can revoke it", async () => {
      await assertFails(deleteDoc(doc(authed("attacker"), "portals", "pr")));
      const db = authed(OWNER);
      const batch = writeBatch(db);
      batch.delete(doc(db, "portals", "pr"));
      batch.update(doc(db, "listings", "H1"), { "rooms.back.publicPortalId": null });
      await assertSucceeds(batch.commit());
    });

    it("shows nothing without a grant", async () => {
      await assertFails(getDoc(doc(windowsOf(authed(VISITOR)), "wBack")));
      await assertFails(getDocs(openIn(authed(VISITOR), "back")));
    });

    it("opens its own room's open dates, by id and by query", async () => {
      await seed((db) => grant(db, "pr", VISITOR));
      const db = authed(VISITOR);
      await assertSucceeds(getDoc(doc(windowsOf(db), "wBack")));
      await assertSucceeds(getDocs(openIn(db, "back")));
    });

    it("opens nothing else: not the other room, the whole place, or the listing", async () => {
      await seed((db) => grant(db, "pr", VISITOR));
      const db = authed(VISITOR);
      await assertFails(getDoc(doc(windowsOf(db), "wFront")));
      await assertFails(getDoc(doc(windowsOf(db), "wWhole")));
      await assertFails(getDoc(doc(db, "listings", "H1")));
      await assertFails(getDocs(openIn(db, "front")));
      await assertFails(getDocs(windowsOf(db)));
      await assertFails(getDocs(query(windowsOf(db), where("status", "==", "OPEN"))));
      // The room's query must pin OPEN: a taken date is its holder's alone.
      await assertFails(getDocs(query(windowsOf(db), where("roomId", "==", "back"))));
    });

    it("another room's link does not open this room", async () => {
      await seed(async (db) => {
        await setDoc(doc(db, "portals", "pf"), { ...roomPortal, roomId: "front" });
        await setDoc(doc(db, "listings", "H1"), { rooms: { front: { publicPortalId: "pf" } } }, { merge: true });
        await grant(db, "pf", VISITOR);
      });
      const db = authed(VISITOR);
      await assertSucceeds(getDocs(openIn(db, "front")));
      await assertFails(getDocs(openIn(db, "back")));
      await assertFails(getDoc(doc(windowsOf(db), "wBack")));
    });

    it("one visitor's grant is useless to another", async () => {
      await seed((db) => grant(db, "pr", VISITOR));
      await assertFails(getDoc(doc(windowsOf(authed("freeloader")), "wBack")));
      await assertFails(getDocs(openIn(authed("freeloader"), "back")));
    });

    it("revoking kills the grant instantly", async () => {
      await seed(async (db) => {
        await grant(db, "pr", VISITOR);
        await setDoc(doc(db, "listings", "H1"), { rooms: { back: { publicPortalId: null } } }, { merge: true });
      });
      await assertFails(getDoc(doc(windowsOf(authed(VISITOR)), "wBack")));
      await assertFails(getDocs(openIn(authed(VISITOR), "back")));
    });

    it("regenerating kills the old grant instantly", async () => {
      await seed(async (db) => {
        await grant(db, "pr", VISITOR);
        await setDoc(doc(db, "portals", "pr2"), roomPortal);
        await setDoc(doc(db, "listings", "H1"), { rooms: { back: { publicPortalId: "pr2" } } }, { merge: true });
      });
      await assertFails(getDoc(doc(windowsOf(authed(VISITOR)), "wBack")));
      await assertFails(getDocs(openIn(authed(VISITOR), "back")));
    });

    it("removing the room kills it too", async () => {
      await seed(async (db) => {
        await grant(db, "pr", VISITOR);
        await setDoc(doc(db, "listings", "H1"), {
          ownerId: OWNER,
          rooms: { front: room("Front bedroom", 1, null) },
        });
      });
      await assertFails(getDoc(doc(windowsOf(authed(VISITOR)), "wBack")));
    });

    it("does not show a date someone else has taken, but shows the visitor their own", async () => {
      await seed(async (db) => {
        await grant(db, "pr", VISITOR);
        await setDoc(doc(db, "bookings", "theirs"), { ...ask("wBack", 10), guestId: "other", status: "CONFIRMED", createdAt: 0 });
        await setDoc(doc(db, "bookings", "mine"), { ...ask("wBack2", 20), status: "CONFIRMED", createdAt: 0 });
        await setDoc(doc(db, "listings", "H1", "windows", "wBack"), { status: "BOOKED", bookingId: "theirs" }, { merge: true });
        await setDoc(doc(db, "listings", "H1", "windows", "wBack2"), { status: "BOOKED", bookingId: "mine" }, { merge: true });
      });
      const db = authed(VISITOR);
      await assertFails(getDoc(doc(windowsOf(db), "wBack")));
      await assertSucceeds(getDoc(doc(windowsOf(db), "wBack2")));
      await assertSucceeds(getDocs(openIn(db, "back")));
    });
  });

  describe("the wider links still cover every room", () => {
    it("the place's link reads every room's dates and the rooms themselves", async () => {
      await seed(async (db) => {
        await setDoc(doc(db, "portals", "pl"), { ...portal, listingId: "H1" });
        await setDoc(doc(db, "listings", "H1"), { publicPortalId: "pl" }, { merge: true });
        await grant(db, "pl", VISITOR);
      });
      const db = authed(VISITOR);
      await assertSucceeds(getDoc(doc(db, "listings", "H1")));
      await assertSucceeds(getDocs(query(windowsOf(db), where("status", "==", "OPEN"))));
      await assertSucceeds(getDoc(doc(windowsOf(db), "wFront")));
    });

    it("a profile link reads every room's dates", async () => {
      await seed(async (db) => {
        await setDoc(doc(db, "portals", "pu"), { ...portal, scope: "USER" });
        await setDoc(doc(db, "users", OWNER, "settings", "prefs"), { profilePortalId: "pu" });
        await grant(db, "pu", VISITOR);
      });
      await assertSucceeds(
        getDocs(query(windowsOf(authed(VISITOR)), where("status", "==", "OPEN"))),
      );
    });

    it("a friend reads every room's dates", async () => {
      await seed((db) => setDoc(doc(db, "users", OWNER, "friends", FRIEND), { since: 0 }));
      await assertSucceeds(getDocs(windowsOf(authed(FRIEND))));
    });
  });

  describe("asking to stay through a room link", () => {
    beforeEach(async () => {
      await seed(async (db) => {
        await setDoc(doc(db, "users", VISITOR), { displayName: "Visitor" });
        await grant(db, "pr", VISITOR);
      });
    });

    it("goes when the ask says it came through the room's link", async () => {
      await assertSucceeds(
        addDoc(collection(authed(VISITOR), "bookings"), { ...ask("wBack", 10), via: "ROOM" }),
      );
    });

    it("is refused unmarked: the other three links are not held", async () => {
      await assertFails(addDoc(collection(authed(VISITOR), "bookings"), ask("wBack", 10)));
    });

    it("only ROOM or nothing may be written there", async () => {
      await assertFails(
        addDoc(collection(authed(VISITOR), "bookings"), { ...ask("wBack", 10), via: "SLOT" }),
      );
      await assertFails(
        addDoc(collection(authed(VISITOR), "bookings"), { ...ask("wBack", 10), via: true }),
      );
    });

    // The worst case: every other link that can cover this window is live too.
    // Unmarked, a fourth token check would make 12 lookups; marked, it is 5.
    it("still goes when the dates, the place and the profile all carry live links", async () => {
      await seed(async (db) => {
        await setDoc(doc(db, "portals", "pw"), { ...portal, scope: "SLOT" });
        await setDoc(doc(db, "portals", "pl"), { ...portal, listingId: "H1" });
        await setDoc(doc(db, "portals", "pu"), { ...portal, scope: "USER" });
        await setDoc(doc(db, "listings", "H1"), { publicPortalId: "pl" }, { merge: true });
        await setDoc(doc(db, "listings", "H1", "windows", "wBack"), { publicPortalId: "pw" }, { merge: true });
        await setDoc(doc(db, "users", OWNER, "settings", "prefs"), { profilePortalId: "pu" });
      });
      await assertSucceeds(
        addDoc(collection(authed(VISITOR), "bookings"), { ...ask("wBack", 10), via: "ROOM" }),
      );
    });

    it("is refused for a room that has no link", async () => {
      await assertFails(
        addDoc(collection(authed(VISITOR), "bookings"), { ...ask("wFront", 10), via: "ROOM" }),
      );
    });

    it("is refused for the whole place, whatever else the visitor holds", async () => {
      await seed(async (db) => {
        await setDoc(doc(db, "portals", "pl"), { ...portal, listingId: "H1" });
        await setDoc(doc(db, "listings", "H1"), { publicPortalId: "pl" }, { merge: true });
        await grant(db, "pl", VISITOR);
      });
      const db = authed(VISITOR);
      await assertFails(addDoc(collection(db, "bookings"), { ...ask("wWhole", 30), via: "ROOM" }));
      // The place's link does cover it, asked the ordinary way.
      await assertSucceeds(addDoc(collection(db, "bookings"), ask("wWhole", 30)));
    });

    it("is refused on the strength of another room's link", async () => {
      await seed(async (db) => {
        await setDoc(doc(db, "portals", "pf"), { ...roomPortal, roomId: "front" });
        await setDoc(doc(db, "listings", "H1"), { rooms: { front: { publicPortalId: "pf" } } }, { merge: true });
        await grant(db, "pf", "frontvisitor");
        await setDoc(doc(db, "users", "frontvisitor"), { displayName: "Front" });
      });
      await assertFails(
        addDoc(collection(authed("frontvisitor"), "bookings"), {
          ...ask("wBack", 10),
          guestId: "frontvisitor",
          via: "ROOM",
        }),
      );
    });

    it("is refused once the link is revoked", async () => {
      await seed((db) =>
        setDoc(doc(db, "listings", "H1"), { rooms: { back: { publicPortalId: null } } }, { merge: true }),
      );
      await assertFails(
        addDoc(collection(authed(VISITOR), "bookings"), { ...ask("wBack", 10), via: "ROOM" }),
      );
    });

    // A friend could self-confirm this slot; a link-holder cannot.
    it("can never skip approval, even on an instant slot", async () => {
      await seed((db) =>
        setDoc(doc(db, "listings", "H1", "windows", "wBack"), { autoAccept: true }, { merge: true }),
      );
      const db = authed(VISITOR);
      const batch = writeBatch(db);
      batch.set(doc(db, "bookings", "grab"), { ...ask("wBack", 10), status: "CONFIRMED", via: "ROOM" });
      batch.update(doc(windowsOf(db), "wBack"), { status: "BOOKED", bookingId: "grab" });
      await assertFails(batch.commit());
      await assertFails(
        setDoc(doc(db, "bookings", "grab2"), { ...ask("wBack", 10), status: "CONFIRMED", via: "ROOM" }),
      );
    });

    it("cannot be marked or unmarked afterwards", async () => {
      await seed(async (db) => {
        await setDoc(doc(db, "bookings", "marked"), { ...ask("wBack", 10), via: "ROOM", createdAt: 0 });
        await setDoc(doc(db, "bookings", "plain"), { ...ask("wBack2", 20), createdAt: 0 });
      });
      await assertFails(updateDoc(doc(authed(OWNER), "bookings", "marked"), { via: null }));
      await assertFails(updateDoc(doc(authed(VISITOR), "bookings", "plain"), { via: "ROOM" }));
    });

    // The host confirms it like any other ask.
    it("is confirmed by the host like any other", async () => {
      await seed((db) =>
        setDoc(doc(db, "bookings", "marked"), { ...ask("wBack", 10), via: "ROOM", createdAt: 0 }),
      );
      const db = authed(OWNER);
      const batch = writeBatch(db);
      batch.update(doc(db, "bookings", "marked"), { status: "CONFIRMED" });
      batch.update(doc(windowsOf(db), "wBack"), { status: "BOOKED", bookingId: "marked" });
      await assertSucceeds(batch.commit());
    });

    it("leaves a friend's ask and instant booking as they were", async () => {
      await seed(async (db) => {
        await setDoc(doc(db, "users", OWNER, "friends", FRIEND), { since: 0 });
        await setDoc(doc(db, "listings", "H1", "windows", "wFront"), { autoAccept: true }, { merge: true });
      });
      const db = authed(FRIEND);
      await assertSucceeds(
        addDoc(collection(db, "bookings"), { ...ask("wBack", 10), guestId: FRIEND }),
      );
      const batch = writeBatch(db);
      batch.set(doc(db, "bookings", "instant"), { ...ask("wFront", 10), guestId: FRIEND, status: "CONFIRMED" });
      batch.update(doc(windowsOf(db), "wFront"), { status: "BOOKED", bookingId: "instant" });
      await assertSucceeds(batch.commit());
    });
  });

  // A single-document read gets 10 lookups, and a window's read rule can make
  // 12 checks' worth when the place, the profile, the room and the dates all
  // carry live links. These pin every reader who arrives last in that chain.
  describe("reading one set of dates at the lookup ceiling", () => {
    beforeEach(async () => {
      await seed(async (db) => {
        await setDoc(doc(db, "portals", "pw"), { ...slotPortal });
        await setDoc(doc(db, "portals", "pl"), { ...portal, listingId: "H1" });
        await setDoc(doc(db, "portals", "pu"), { ...portal, scope: "USER" });
        await setDoc(doc(db, "listings", "H1"), { publicPortalId: "pl" }, { merge: true });
        await setDoc(doc(db, "listings", "H1", "windows", "wBack"), { publicPortalId: "pw" }, { merge: true });
        await setDoc(doc(db, "users", OWNER, "settings", "prefs"), { profilePortalId: "pu" });
      });
    });

    it("a date-link visitor reads an open room's dates", async () => {
      await seed((db) => grant(db, "pw", VISITOR));
      await assertSucceeds(getDoc(doc(windowsOf(authed(VISITOR)), "wBack")));
    });

    // A slot link shows its dates as taken rather than vanishing.
    it("a date-link visitor reads them once someone else has taken them", async () => {
      await seed(async (db) => {
        await grant(db, "pw", VISITOR);
        await setDoc(doc(db, "bookings", "theirs"), { ...ask("wBack", 10), guestId: "other", status: "CONFIRMED", createdAt: 0 });
        await setDoc(doc(db, "listings", "H1", "windows", "wBack"), { status: "BOOKED", bookingId: "theirs" }, { merge: true });
      });
      await assertSucceeds(getDoc(doc(windowsOf(authed(VISITOR)), "wBack")));
    });

    // The holder check reads the booking in one lookup and errors when it is
    // gone; the links checked after it must still be heard.
    it("a date-link visitor still reads dates whose booking no longer exists", async () => {
      await seed(async (db) => {
        await grant(db, "pw", VISITOR);
        await setDoc(doc(db, "listings", "H1", "windows", "wBack"), { status: "BOOKED", bookingId: "gone" }, { merge: true });
      });
      await assertSucceeds(getDoc(doc(windowsOf(authed(VISITOR)), "wBack")));
      await assertFails(getDoc(doc(windowsOf(authed("nobody")), "wBack")));
    });

    it("the guest holding them reads them with no grant at all", async () => {
      await seed(async (db) => {
        await setDoc(doc(db, "bookings", "mine"), { ...ask("wBack", 10), status: "CONFIRMED", createdAt: 0 });
        await setDoc(doc(db, "listings", "H1", "windows", "wBack"), { status: "BOOKED", bookingId: "mine" }, { merge: true });
      });
      await assertSucceeds(getDoc(doc(windowsOf(authed(VISITOR)), "wBack")));
    });

    it("a room-link visitor reads them, by id and by query", async () => {
      await seed((db) => grant(db, "pr", VISITOR));
      await assertSucceeds(getDoc(doc(windowsOf(authed(VISITOR)), "wBack")));
      await assertSucceeds(getDocs(openIn(authed(VISITOR), "back")));
    });

    // The room's link is checked before each slot's own, so a room whose every
    // date carries a link of its own still costs the query one shared check.
    it("a room's query survives every one of its dates carrying its own link", async () => {
      await seed(async (db) => {
        await grant(db, "pr", VISITOR);
        for (let index = 0; index < 12; index++) {
          await setDoc(doc(db, "portals", `ps${index}`), { ...slotPortal });
          await setDoc(doc(db, "listings", "H1", "windows", `many${index}`), {
            ...dates("back", 100 + index * 5),
            publicPortalId: `ps${index}`,
          });
        }
      });
      await assertSucceeds(getDocs(openIn(authed(VISITOR), "back")));
    });
  });
});

// These can hold a door code, so every route that merely shows someone the
// place has to be shut out one by one.
describe("check-out instructions", () => {
  const FRIEND = "friend-of-host";
  const ASKER = "pending-asker";
  const GUEST_A = "guest-of-attic";
  const GUEST_B = "guest-of-back";
  const GUEST_WHOLE = "guest-of-house";
  const VISITOR = "link-visitor";

  function checkout(db: Firestore, key: string) {
    return doc(db, "listings", "HC", "checkout", key);
  }

  function stay(guestId: string, windowId: string, status: string) {
    return {
      listingId: "HC",
      ownerId: OWNER,
      guestId,
      windowId,
      start: isoIn(10),
      end: isoIn(14),
      status,
      cancelledBy: null,
      cancelReason: null,
      hiddenBy: [],
      createdAt: 0,
    };
  }

  async function confirmedStay(
    db: Firestore,
    guestId: string,
    windowId: string,
    roomId: string | null,
  ): Promise<void> {
    const bookingId = `stay-${guestId}`;
    await setDoc(doc(db, "listings", "HC", "windows", windowId), {
      start: isoIn(10),
      end: isoIn(14),
      status: "BOOKED",
      bookingId,
      roomId,
    });
    await setDoc(doc(db, "bookings", bookingId), stay(guestId, windowId, "CONFIRMED"));
    await setDoc(doc(db, "listings", "HC", "guests", guestId), { bookingId });
  }

  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "HC"), {
        ownerId: OWNER,
        title: "House",
        type: "HOUSE",
        publicPortalId: "pc",
        rooms: {
          attic: { name: "Attic", order: 0 },
          back: { name: "Back", order: 1 },
        },
      });
      await setDoc(checkout(db, "place"), { text: "Bins out on Sunday." });
      await setDoc(checkout(db, "attic"), { text: "Door code 1234." });
      await setDoc(checkout(db, "back"), { text: "Key under the mat." });
      await setDoc(doc(db, "users", OWNER, "friends", FRIEND), { since: 0 });
      await setDoc(doc(db, "users", FRIEND, "friends", OWNER), { since: 0 });
      await confirmedStay(db, GUEST_A, "wAttic", "attic");
      await confirmedStay(db, GUEST_B, "wBack", "back");
      await confirmedStay(db, GUEST_WHOLE, "wWhole", null);
    });
  });

  it("the owner writes, reads, lists and deletes them", async () => {
    const db = authed(OWNER);
    await assertSucceeds(setDoc(checkout(db, "place"), { text: "Strip the bed." }));
    await assertSucceeds(setDoc(checkout(db, "garden"), { text: "Lock the gate." }));
    await assertSucceeds(getDoc(checkout(db, "attic")));
    await assertSucceeds(getDocs(collection(db, "listings", "HC", "checkout")));
    await assertSucceeds(deleteDoc(checkout(db, "attic")));
  });

  it("nobody else writes or deletes them", async () => {
    for (const uid of [FRIEND, GUEST_A, STRANGER]) {
      await assertFails(setDoc(checkout(authed(uid), "place"), { text: "Mine now." }));
      await assertFails(deleteDoc(checkout(authed(uid), "attic")));
    }
  });

  it("a new place carries them in the commit that creates it", async () => {
    const db = credentialed(OWNER);
    const batch = writeBatch(db);
    batch.set(doc(db, "listings", "HNEW"), { ownerId: OWNER, title: "New" });
    batch.set(doc(db, "listings", "HNEW", "checkout", "place"), { text: "Hi." });
    await assertSucceeds(batch.commit());
  });

  it("they can't ride in with a place created in someone else's name", async () => {
    const db = credentialed(STRANGER);
    const batch = writeBatch(db);
    batch.set(doc(db, "listings", "HFAKE"), { ownerId: OWNER, title: "New" });
    batch.set(doc(db, "listings", "HFAKE", "checkout", "place"), { text: "Hi." });
    await assertFails(batch.commit());
  });

  it("the key set and the length cap hold", async () => {
    const db = authed(OWNER);
    await assertFails(setDoc(checkout(db, "place"), { text: "Hi.", extra: 1 }));
    await assertFails(setDoc(checkout(db, "place"), { text: 7 }));
    await assertFails(setDoc(checkout(db, "place"), { text: "" }));
    await assertFails(setDoc(checkout(db, "place"), { text: "x".repeat(2001) }));
    await assertSucceeds(setDoc(checkout(db, "place"), { text: "x".repeat(2000) }));
  });

  it("a friend of the host reads the place and none of them", async () => {
    const db = authed(FRIEND);
    await assertSucceeds(getDoc(doc(db, "listings", "HC")));
    await assertFails(getDoc(checkout(db, "place")));
    await assertFails(getDoc(checkout(db, "attic")));
    await assertFails(getDocs(collection(db, "listings", "HC", "checkout")));
  });

  it("someone who has only asked reads none of them", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "listings", "HC", "windows", "wOpen"), {
        start: isoIn(20),
        end: isoIn(24),
        status: "OPEN",
        bookingId: null,
        roomId: "attic",
      });
      await setDoc(doc(db, "bookings", "ask"), {
        ...stay(ASKER, "wOpen", "REQUESTED"),
        start: isoIn(20),
        end: isoIn(24),
      });
      // Planted directly: the pointer's own rule would refuse it.
      await setDoc(doc(db, "listings", "HC", "guests", ASKER), { bookingId: "ask" });
    });
    await assertFails(getDoc(checkout(authed(ASKER), "place")));
    await assertFails(getDoc(checkout(authed(ASKER), "attic")));
  });

  it("a confirmed guest reads the place's", async () => {
    for (const uid of [GUEST_A, GUEST_B, GUEST_WHOLE]) {
      await assertSucceeds(getDoc(checkout(authed(uid), "place")));
    }
  });

  it("a guest in one room reads that room's and not another's", async () => {
    await assertSucceeds(getDoc(checkout(authed(GUEST_A), "attic")));
    await assertFails(getDoc(checkout(authed(GUEST_A), "back")));
    await assertSucceeds(getDoc(checkout(authed(GUEST_B), "back")));
    await assertFails(getDoc(checkout(authed(GUEST_B), "attic")));
  });

  // A guest allowed to read a key learns it is empty rather than being refused,
  // which is what lets the client tell "none written" from "not yours".
  it("a room with none written answers its own guest", async () => {
    await seed((db) => deleteDoc(checkout(db, "attic")));
    await assertSucceeds(getDoc(checkout(authed(GUEST_A), "attic")));
  });

  it("a guest with the whole place reads no room's", async () => {
    await assertFails(getDoc(checkout(authed(GUEST_WHOLE), "attic")));
    await assertFails(getDoc(checkout(authed(GUEST_WHOLE), "back")));
  });

  it("no guest can list them", async () => {
    await assertFails(
      getDocs(collection(authed(GUEST_A), "listings", "HC", "checkout")),
    );
  });

  it("a guest with no pointer reads none, and claiming one opens them", async () => {
    await seed((db) => deleteDoc(doc(db, "listings", "HC", "guests", GUEST_A)));
    const db = authed(GUEST_A);
    await assertFails(getDoc(checkout(db, "place")));
    await assertFails(getDoc(checkout(db, "attic")));
    await assertSucceeds(
      setDoc(doc(db, "listings", "HC", "guests", GUEST_A), {
        bookingId: `stay-${GUEST_A}`,
      }),
    );
    await assertSucceeds(getDoc(checkout(db, "place")));
    await assertSucceeds(getDoc(checkout(db, "attic")));
  });

  it("access dies when the stay is cancelled", async () => {
    await seed((db) =>
      setDoc(doc(db, "bookings", `stay-${GUEST_A}`), {
        ...stay(GUEST_A, "wAttic", "CANCELLED"),
      }),
    );
    await assertFails(getDoc(checkout(authed(GUEST_A), "place")));
    await assertFails(getDoc(checkout(authed(GUEST_A), "attic")));
  });

  describe("after check-out", () => {
    async function endStay(daysAgo: number): Promise<void> {
      const dates = { start: isoIn(-daysAgo - 4), end: isoIn(-daysAgo) };
      await seed(async (db) => {
        await setDoc(doc(db, "bookings", `stay-${GUEST_A}`), {
          ...stay(GUEST_A, "wAttic", "CONFIRMED"),
          ...dates,
        });
        await updateDoc(doc(db, "listings", "HC", "windows", "wAttic"), dates);
      });
    }

    it("a guest still reads both 59 days on", async () => {
      await endStay(59);
      await assertSucceeds(getDoc(checkout(authed(GUEST_A), "place")));
      await assertSucceeds(getDoc(checkout(authed(GUEST_A), "attic")));
    });

    it("a guest is refused both 61 days on", async () => {
      await endStay(61);
      await assertFails(getDoc(checkout(authed(GUEST_A), "place")));
      await assertFails(getDoc(checkout(authed(GUEST_A), "attic")));
    });

    it("the owner still reads them", async () => {
      await endStay(61);
      await assertSucceeds(getDoc(checkout(authed(OWNER), "place")));
      await assertSucceeds(getDoc(checkout(authed(OWNER), "attic")));
    });

    it("the guest still reads the place itself", async () => {
      await endStay(61);
      await assertSucceeds(getDoc(doc(authed(GUEST_A), "listings", "HC")));
    });
  });

  it("a share-link visitor holding a grant reads none of them", async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "portals", "pc"), { ...portal, listingId: "HC" });
      await setDoc(doc(db, "portals", "pc", "grants", VISITOR), {
        expires: Timestamp.fromMillis(Date.now() + 86_400_000),
      });
    });
    const db = authed(VISITOR);
    await assertSucceeds(getDoc(doc(db, "listings", "HC")));
    await assertFails(getDoc(checkout(db, "place")));
    await assertFails(getDoc(checkout(db, "attic")));
  });

  it("a share-link guest reads them once their stay is confirmed", async () => {
    await seed((db) => confirmedStay(db, VISITOR, "wLink", "attic"));
    const db = authed(VISITOR);
    await assertSucceeds(getDoc(checkout(db, "place")));
    await assertSucceeds(getDoc(checkout(db, "attic")));
    await assertFails(getDoc(checkout(db, "back")));
  });
});

// The client's own functions, run as each party against the real rules.
describe("the client's own writes", () => {
  const HOST = "cwhost";
  const GUEST = "cwguest";
  const deletedPhotos: string[] = [];
  let acting: Firestore;

  function modules() {
    mock.module("../src/lib/firebase", () => ({
      db: () => acting,
      onSnapshotError: () => () => undefined,
    }));
    mock.module("../src/lib/photos", () => ({
      deleteListingPhoto: async (
        ownerId: string,
        listingId: string,
        photoId: string,
      ) => {
        deletedPhotos.push(`${ownerId}/${listingId}/${photoId}`);
      },
    }));
    return Promise.all([
      import("../src/lib/bookings"),
      import("../src/lib/listings"),
      import("../src/lib/requests"),
      import("../src/lib/settings"),
    ]);
  }

  async function stored(...path: [string, ...string[]]) {
    let data: Record<string, unknown> | undefined;
    await seed(async (db) => {
      data = (await getDoc(doc(db, ...path))).data();
    });
    return data;
  }

  const asked = {
    id: "cwb",
    listingId: "CWL",
    ownerId: HOST,
    guestId: GUEST,
    windowId: "cww",
    start: isoIn(10),
    end: isoIn(14),
    status: "REQUESTED",
    cancelledBy: null,
    cancelReason: null,
    hiddenBy: [],
    via: null,
    createdAt: 0,
  } as const;

  beforeEach(async () => {
    deletedPhotos.length = 0;
    await seed(async (db) => {
      await setDoc(doc(db, "users", HOST), { displayName: "Host" });
      await setDoc(doc(db, "users", GUEST), { displayName: "Guest" });
      await setDoc(doc(db, "listings", "CWL"), {
        ownerId: HOST,
        title: "Flat",
        type: "FLAT",
      });
      await setDoc(doc(db, "listings", "CWL", "windows", "cww"), {
        start: asked.start,
        end: asked.end,
        status: "BOOKED",
        bookingId: asked.id,
        autoAccept: false,
        details: "",
      });
      const { id: _id, ...fields } = asked;
      await setDoc(doc(db, "bookings", asked.id), {
        ...fields,
        status: "CONFIRMED",
      });
    });
  });

  // Each holds a copy from before the host confirmed.
  it("cancelling from a stale copy still hands the dates back", async () => {
    const [{ cancelBookingAsGuest }] = await modules();
    acting = authed(GUEST);
    await cancelBookingAsGuest(asked);
    expect(await stored("bookings", asked.id)).toMatchObject({
      status: "CANCELLED",
      cancelledBy: GUEST,
      cancelReason: "STAY_CANCELLED",
    });
    expect(await stored("listings", "CWL", "windows", "cww")).toMatchObject({
      status: "OPEN",
      bookingId: null,
    });
  });

  it("declining from a stale copy still hands the dates back", async () => {
    const [{ cancelBookingAsOwner }] = await modules();
    acting = authed(HOST);
    await cancelBookingAsOwner(asked);
    expect(await stored("listings", "CWL", "windows", "cww")).toMatchObject({
      status: "OPEN",
      bookingId: null,
    });
  });

  it("withdrawing an ask leaves the slot to whoever holds it", async () => {
    await seed(async (db) => {
      const { id: _id, ...fields } = asked;
      await setDoc(doc(db, "bookings", "cwother"), fields);
    });
    const [{ cancelBookingAsGuest }] = await modules();
    acting = authed(GUEST);
    await cancelBookingAsGuest({ ...asked, id: "cwother" });
    expect(await stored("bookings", "cwother")).toMatchObject({
      status: "CANCELLED",
      cancelReason: "WITHDRAWN",
    });
    expect(await stored("listings", "CWL", "windows", "cww")).toMatchObject({
      status: "BOOKED",
      bookingId: asked.id,
    });
  });

  it("deleting a place deletes its photos and its rooms'", async () => {
    const [, { deleteListing }] = await modules();
    acting = credentialed(HOST);
    const photo = (id: string) => ({ id, url: "" });
    await deleteListing(
      {
        id: "CWL",
        ownerId: HOST,
        title: "Flat",
        type: "FLAT",
        description: "",
        location: { label: "", lat: 0, lng: 0, geohash: "" },
        photos: [photo("cover")],
        rooms: {
          r1: {
            id: "r1",
            name: "Back",
            note: "",
            photos: [photo("bed")],
            publicPortalId: null,
            order: 0,
          },
        },
        publicPortalId: null,
        createdAt: 0,
      },
      [],
    );
    expect(deletedPhotos.sort()).toEqual([
      `${HOST}/CWL/bed`,
      `${HOST}/CWL/cover`,
    ]);
  });

  it("accepting when both asked spends both requests", async () => {
    const ask = (from: string, to: string, fromName: string) => ({
      from,
      to,
      fromName,
      fromUsername: "",
      fromPhotoURL: null,
      createdAt: 0,
    });
    await seed(async (db) => {
      await setDoc(
        doc(db, "connectRequests", `${GUEST}_${HOST}`),
        ask(GUEST, HOST, "Guest"),
      );
      await setDoc(
        doc(db, "connectRequests", `${HOST}_${GUEST}`),
        ask(HOST, GUEST, "Host"),
      );
    });
    const [, , { acceptRequest }] = await modules();
    acting = authed(HOST);
    await acceptRequest(
      { uid: HOST, username: "", displayName: "Host", photoURL: null },
      {
        ...ask(GUEST, HOST, "Guest"),
        id: `${GUEST}_${HOST}`,
        toName: "",
        toUsername: "",
        toPhotoURL: null,
        portalId: null,
      },
    );
    expect(await stored("users", HOST, "friends", GUEST)).toMatchObject({
      accepted: true,
    });
    const askerEntry = await stored("users", GUEST, "friends", HOST);
    expect(askerEntry).toBeDefined();
    expect(askerEntry).not.toHaveProperty("accepted");
    expect(await stored("connectRequests", `${GUEST}_${HOST}`)).toBeUndefined();
    expect(await stored("connectRequests", `${HOST}_${GUEST}`)).toBeUndefined();
  });

  it("switching one email kind leaves the others as stored", async () => {
    await seed((db) =>
      setDoc(doc(db, "users", HOST, "settings", "prefs"), {
        notify: { bookingTaken: false },
      }),
    );
    const [, , , { setEmailNotify }] = await modules();
    acting = authed(HOST);
    await setEmailNotify(HOST, "connectRequest", false);
    expect(await stored("users", HOST, "settings", "prefs")).toEqual({
      notify: { bookingTaken: false, connectRequest: false },
    });
  });
});
