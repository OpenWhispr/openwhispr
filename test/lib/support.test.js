const assert = require("node:assert/strict");
const test = require("node:test");

const load = () => import("../../src/lib/support.ts");

test("engines name public providers and models but never private endpoints", async () => {
  const { describeEngine } = await load();

  assert.equal(
    describeEngine({ mode: "local", provider: "nvidia", model: "parakeet-tdt-0.6b-v3" }),
    "local · nvidia · parakeet-tdt-0.6b-v3"
  );
  assert.equal(
    describeEngine({ mode: "providers", provider: "openai", model: "gpt-4o-mini-transcribe" }),
    "providers · openai · gpt-4o-mini-transcribe"
  );
  assert.equal(
    describeEngine({ mode: "openwhispr", provider: "openwhispr", model: "" }),
    "openwhispr"
  );
  for (const mode of ["self-hosted", "enterprise"]) {
    assert.equal(describeEngine({ mode, provider: "acme-internal", model: "secret-model" }), mode);
  }
  assert.equal(
    describeEngine({ mode: "providers", provider: "custom", model: "team-llm.corp" }),
    "providers"
  );
});

test("the OS reads the way a person would write it", async () => {
  const { describeOs } = await load();

  assert.equal(
    describeOs({ platform: "darwin", arch: "arm64", osVersion: "26.1" }),
    "macOS 26.1 (arm64)"
  );
  assert.equal(
    describeOs({ platform: "win32", arch: "x64", osVersion: "10.0.26100" }),
    "Windows 10.0.26100 (x64)"
  );
  assert.equal(
    describeOs({ platform: "freebsd", arch: "x64", osVersion: "14" }),
    "freebsd 14 (x64)"
  );
});

test("the GitHub issue form opens with version and OS filled in", async () => {
  const { githubIssueUrl } = await load();

  const url = new URL(githubIssueUrl({ appVersion: "1.12.3", os: "macOS 26.1 (arm64)" }));
  assert.equal(url.origin + url.pathname, "https://github.com/OpenWhispr/openwhispr/issues/new");
  assert.equal(url.searchParams.get("template"), "bug_report.yml");
  assert.equal(url.searchParams.get("version"), "1.12.3");
  assert.equal(url.searchParams.get("os"), "macOS 26.1 (arm64)");
  assert.equal(new URL(githubIssueUrl({})).searchParams.has("version"), false);
});

test("the email draft carries only the version and OS, in mailto and Gmail form", async () => {
  const { supportMailto, supportGmailComposeUrl } = await load();
  const diagnostics = { appVersion: "1.12.3", os: "macOS 26.1 (arm64)", plan: "pro" };

  const mailto = new URL(supportMailto(diagnostics));
  assert.equal(mailto.pathname, "support@openwhispr.com");
  const body = decodeURIComponent(mailto.search.split("&body=")[1]);
  assert.equal(body, "\n\n---\nApp version: 1.12.3\nOS: macOS 26.1 (arm64)");

  const gmail = new URL(supportGmailComposeUrl(diagnostics));
  assert.equal(gmail.searchParams.get("to"), "support@openwhispr.com");
  assert.equal(gmail.searchParams.get("body"), body);
});
