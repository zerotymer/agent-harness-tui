import assert from "node:assert/strict";
import { test } from "node:test";
import { BODY, fakeService, ITEMS, PROJECT, REPO, TOKEN } from "./fake-service.test.js";
import * as service from "./service.js";

test("service URLs: https, or http to loopback only", () => {
  assert.equal(service.checkUrl(" https://hcs.example/ "), "https://hcs.example");
  assert.equal(service.checkUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(service.checkUrl("http://localhost:8080/"), "http://localhost:8080");
  assert.equal(service.checkUrl("http://[::1]:8080"), "http://[::1]:8080");
  for (const bad of [
    "http://hcs.example",
    "ftp://hcs.example",
    "https://user:pw@hcs.example",
    "https://hcs.example/?token=x",
    "hcs.example",
  ]) {
    assert.throws(() => service.checkUrl(bad), /https/, bad);
  }
});

test("lists skills and references with the token; bodies are never fetched", async () => {
  const fake = await fakeService();
  try {
    const l = await service.list({ url: fake.url, project: PROJECT.toUpperCase(), token: TOKEN });
    assert.deepEqual(l.status, { kind: "connected", version: "0.1.0" });
    assert.deepEqual(
      l.skills.map((s) => [s.name, s.blocked !== undefined]),
      [
        ["team-release", false],
        ["private-ops", false],
        ["Bad Name", true],
      ],
    );
    assert.equal(l.skills[0]?.address, `${REPO}/${ITEMS[0]?.id}`);
    assert.equal(l.skills[0]?.description, "Release steps: tag, build, publish");
    assert.deepEqual(
      l.references.map((r) => r.label),
      ["deploy runbook"],
    );
    assert.ok(fake.requests.every((r) => !r.path.includes("/files/")));
    assert.ok(
      fake.requests.filter((r) => r.path !== "/health").every((r) => r.auth === `Bearer ${TOKEN}`),
    );
    assert.ok(fake.requests.every((r) => r.agent?.startsWith("agent-harness-tui/")));
    assert.ok(fake.requests.some((r) => r.path === `/v1/projects/${PROJECT}/items?kind=skill`));
  } finally {
    await fake.close();
  }
});

test("statuses: auth failure, no token, unsupported version, unreachable", async () => {
  const fake = await fakeService();
  try {
    const c = { url: fake.url, project: PROJECT };
    assert.deepEqual((await service.list({ ...c, token: "wrong" })).status, {
      kind: "auth-failed",
      version: "0.1.0",
      noToken: false,
    });
    const none = await service.list({ ...c, token: undefined });
    assert.equal(none.status.kind === "auth-failed" && none.status.noToken, true);
    fake.version = "0.2.0";
    const old = await service.list({ ...c, token: TOKEN });
    assert.equal(old.status.kind, "incompatible");
    assert.deepEqual(old.skills, []);
  } finally {
    await fake.close();
  }
  const gone = await service.list({ url: fake.url, project: PROJECT, token: TOKEN });
  assert.equal(gone.status.kind, "unreachable");
  await assert.rejects(service.list({ url: fake.url, project: "my-project", token: TOKEN }));
});

test("the stub has the frontmatter and directions only", () => {
  const address = `${REPO}/${ITEMS[1]?.id}`;
  const text = service.stubText(
    { name: "private-ops", description: 'Ops "runbook": restarts', address },
    "https://hcs.example",
    "HCS_TOKEN",
  );
  assert.ok(
    text.startsWith('---\nname: "private-ops"\ndescription: "Ops \\"runbook\\": restarts"\n---\n'),
  );
  assert.ok(text.includes(`\`${address}\``));
  assert.ok(
    text.includes(`https://hcs.example/v1/repos/${REPO}/items/${ITEMS[1]?.id}/files/SKILL.md`),
  );
  assert.ok(text.includes("`HCS_TOKEN`"));
  assert.ok(text.includes("do not guess"));
  assert.ok(!text.includes(BODY));
});
