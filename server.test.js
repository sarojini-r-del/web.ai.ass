const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createServer } = require("./server");

async function withServer(callback, storagePath) {
  const ownsStorage = !storagePath;
  let directory;
  if (ownsStorage) {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "factline-test-"));
    storagePath = path.join(directory, "knowledge-base.json");
  }
  const server = createServer({ storagePath });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    if (ownsStorage) fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function post(baseUrl, pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

test("imports facts and queries inferred answers", async () => {
  await withServer(async (baseUrl) => {
    const imported = await post(baseUrl, "/api/documents", {
      name: "courses.json",
      facts: [
        { subject: "CS101", relation: "prerequisite_of", object: "CS201" },
        { subject: "CS201", relation: "prerequisite_of", object: "CS301" }
      ]
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.body.sourceFactCount, 2);
    assert.equal(imported.body.allFactCount, 3);

    const queried = await post(baseUrl, "/api/query", {
      entity: "CS101",
      relation: "prerequisite_of",
      direction: "outgoing"
    });
    assert.equal(queried.status, 200);
    assert.deepEqual(queried.body.answers.map((answer) => answer.answer), ["CS201", "CS301"]);
    assert.equal(queried.body.answers[1].inferred, true);

    const evaluated = await post(baseUrl, "/api/evaluate", {
      tests: [{
        subject: "CS101",
        relation: "prerequisite_of",
        direction: "outgoing",
        expected: ["CS201", "CS301"]
      }]
    });
    assert.equal(evaluated.status, 200);
    assert.equal(evaluated.body.exactMatches, 1);
    assert.equal(evaluated.body.accuracy, 1);
  });
});

test("rejects invalid document facts", async () => {
  await withServer(async (baseUrl) => {
    const response = await post(baseUrl, "/api/documents", {
      name: "bad.json",
      facts: [{ subject: "", relation: "part_of", object: "University" }]
    });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /No valid facts/);
  });
});

test("persists and restores the knowledge base", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "factline-test-"));
  const storagePath = path.join(directory, "knowledge-base.json");
  try {
    await withServer(async (baseUrl) => {
      const imported = await post(baseUrl, "/api/documents", {
        name: "persistent.json",
        facts: [{ subject: "A", relation: "part_of", object: "B" }]
      });
      assert.equal(imported.status, 200);
    }, storagePath);

    await withServer(async (baseUrl) => {
      const current = await fetch(`${baseUrl}/api/documents/current`);
      assert.equal(current.status, 200);
      assert.deepEqual(await current.json(), {
        name: "persistent.json",
        sourceFactCount: 1,
        allFactCount: 1,
        facts: [{ subject: "A", relation: "part_of", object: "B" }]
      });
    }, storagePath);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
