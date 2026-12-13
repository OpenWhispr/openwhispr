const test = require("node:test");
const assert = require("node:assert/strict");

test("only a note in a known Private space, unshared, is read by the user alone", async () => {
  const { noteAudience, othersCanRead } = await import("../../src/services/tools/noteAudience.ts");
  const privateSpace = { kind: "private", name: "Private" };
  const team = { kind: "team", name: "Engineering" };
  const plain = { is_shared: 0, share_token: null, cloud_id: null };

  assert.deepEqual(noteAudience(privateSpace, plain), { kind: "private" });
  assert.equal(othersCanRead(noteAudience(privateSpace, plain)), false);
  assert.deepEqual(noteAudience(team, plain), { kind: "team", spaceName: "Engineering" });
  assert.deepEqual(noteAudience(team), { kind: "team", spaceName: "Engineering" });
  for (const shared of [
    { ...plain, is_shared: 1 },
    { ...plain, share_token: "tok" },
    // A note that just left a team: teammates read its server row until the retraction lands.
    { ...plain, left_team: 1, cloud_id: "cloud-1" },
  ]) {
    assert.deepEqual(noteAudience(privateSpace, shared), { kind: "shared" });
  }
  // A space the app can't place asks first.
  assert.deepEqual(noteAudience(undefined, plain), { kind: "unknown" });
  assert.equal(othersCanRead(noteAudience(undefined, plain)), true);
});

test("only a locally private cloud note needs a sharing lookup", async (t) => {
  const { resolveNoteAudience } = await import("../../src/services/tools/noteAudience.ts");
  const space = { kind: "private", name: "Private" };
  const backedUp = { is_shared: 0, share_token: null, cloud_id: "cloud-1" };
  const lookup = t.mock.fn(async () => ({ share: { visibility: "private" } }));
  assert.equal(
    (await resolveNoteAudience(space, { ...backedUp, cloud_id: null }, lookup)).kind,
    "private"
  );
  assert.equal(
    (await resolveNoteAudience(space, { ...backedUp, is_shared: 1 }, lookup)).kind,
    "shared"
  );
  assert.equal(
    (await resolveNoteAudience({ kind: "team", name: "Docs" }, backedUp, lookup)).kind,
    "team"
  );
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal((await resolveNoteAudience(space, backedUp, lookup)).kind, "private");
  assert.deepEqual(lookup.mock.calls[0].arguments, ["cloud-1"]);
});

test("a cloud note with other readers needs approval; an unreachable server leaves it private", async () => {
  const { resolveNoteAudience, resolveCloudNoteAudience } =
    await import("../../src/services/tools/noteAudience.ts");
  const space = { kind: "private", name: "Private" };
  const note = { is_shared: 0, share_token: null, cloud_id: "cloud-1" };
  const audience = (visibility, access) =>
    resolveNoteAudience(space, note, async () => ({ share: { visibility }, access }));
  for (const visibility of ["link", "domain", "invited"]) {
    assert.deepEqual(await audience(visibility), { kind: "shared", remoteShared: true });
  }
  assert.deepEqual(await audience("private", { my_permission: "owner", grants: [] }), {
    kind: "private",
  });
  assert.deepEqual(
    await audience("private", { my_permission: "owner", grants: [{ id: "reader" }] }),
    { kind: "shared" }
  );
  assert.deepEqual(await audience("private", { my_permission: "editor", grants: [] }), {
    kind: "shared",
  });
  // An answer that isn't a clean "private" asks.
  assert.deepEqual(await audience(undefined), { kind: "unknown" });
  assert.deepEqual(await audience("public-ish"), { kind: "unknown" });

  const failing = (error) =>
    resolveNoteAudience(space, note, async () => {
      throw error;
    });
  const apiError = (status, code) => Object.assign(new Error("refused"), { status, code });
  // Nothing learned: offline, signed out, a 5xx, a timeout, no cloud copy.
  for (const error of [
    new Error("Offline"),
    apiError(0),
    apiError(0, "AUTH_CONTEXT_UNVALIDATED"),
    apiError(401, "AUTH_EXPIRED"),
    apiError(404),
    apiError(400, "not_found"),
    apiError(408),
    apiError(429),
    apiError(500),
    apiError(503, "SERVER_ERROR"),
  ]) {
    assert.deepEqual(await failing(error), { kind: "private" }, `${error.status} ${error.code}`);
  }
  // The server answered with a refusal: ask.
  for (const error of [apiError(403, "SSO_REQUIRED"), apiError(403), apiError(400)]) {
    assert.deepEqual(await failing(error), { kind: "unknown" }, `${error.status} ${error.code}`);
  }
  // The share read succeeded but its access list failed: a share it found still counts, and
  // "private" asks, since a grant may be missing.
  const partial = (visibility) =>
    resolveNoteAudience(space, note, async () => ({
      share: { visibility },
      accessUnavailable: true,
    }));
  assert.deepEqual(await partial("private"), { kind: "unknown" });
  assert.deepEqual(await partial("link"), { kind: "shared", remoteShared: true });

  // The cloud lookup on its own tells "unreachable" from "answered, but unclear".
  const failed = await resolveCloudNoteAudience("cloud-1", async () => {
    throw new Error("Offline");
  });
  assert.equal(failed.kind, "unreachable");
  const refused = await resolveCloudNoteAudience("cloud-1", async () => {
    throw apiError(403, "SSO_REQUIRED");
  });
  assert.equal(refused.kind, "unknown");
});

test("a stalled cloud lookup gives up after ten seconds, even without a turn signal", async (t) => {
  const { resolveNoteAudience } = await import("../../src/services/tools/noteAudience.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reply = Promise.withResolvers();
  const pending = resolveNoteAudience(
    { kind: "private", name: "Private" },
    { is_shared: 0, share_token: null, cloud_id: "cloud-1" },
    () => reply.promise
  );
  t.mock.timers.tick(10_000);
  assert.deepEqual(await pending, { kind: "private" });
  reply.reject(new Error("Late network failure"));
});

test("hidden and reordering characters are shown by code point; joiners and breaks stay", async () => {
  const { revealHiddenCharacters } = await import("../../src/utils/revealHiddenCharacters.ts");
  assert.equal(
    revealHiddenCharacters("a\u202Eb\u2066c\u200Bd\u00ADe\u0007f"),
    "a⟨U+202E⟩b⟨U+2066⟩c⟨U+200B⟩d⟨U+00AD⟩e⟨U+0007⟩f"
  );
  assert.equal(revealHiddenCharacters("one\r\ntwo\tthree"), "one\ntwo\tthree");
  assert.equal(revealHiddenCharacters("👩\u200D💻 \u200C"), "👩\u200D💻 \u200C");
  assert.equal(revealHiddenCharacters("x\u2028y"), "x⟨U+2028⟩y");
});
