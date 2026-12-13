const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_SOURCE_FACTS = 5000;
const MAX_DERIVED_FACTS = 5000;
const DEFAULT_STORAGE_PATH = path.join(__dirname, "knowledge-base.json");
const TRANSITIVE_RELATIONS = new Set(["part_of", "is_a", "prerequisite_of"]);
const SYMMETRIC_RELATIONS = new Set(["co_requisite_with", "collaborates_with", "collaborates", "related_to"]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function normalized(value) {
  return String(value).trim().toLocaleLowerCase();
}

function factKey(fact) {
  return [fact.subject, fact.relation, fact.object].map(normalized).join("\u0000");
}

function makeFact(subject, relation, object, proof, inferred = false) {
  return {
    subject: subject.trim(),
    relation: relation.trim(),
    object: object.trim(),
    proof,
    inferred
  };
}

function validateFacts(records) {
  if (!Array.isArray(records)) throw new HttpError(400, "Facts must be an array.");

  const seen = new Set();
  const facts = [];
  for (const record of records) {
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    const values = [record.subject, record.relation, record.object];
    if (values.some((value) => typeof value !== "string" || !value.trim())) continue;
    const fact = makeFact(...values, null);
    const key = factKey(fact);
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push(fact);
  }

  if (!facts.length) throw new HttpError(400, "No valid facts found.");
  if (facts.length > MAX_SOURCE_FACTS) {
    throw new HttpError(400, `Documents may contain at most ${MAX_SOURCE_FACTS} unique facts.`);
  }
  for (const fact of facts) {
    fact.proof = [{ subject: fact.subject, relation: fact.relation, object: fact.object }];
  }
  return facts;
}

function deriveKnowledgeBase(facts) {
  const indexed = new Map(facts.map((fact) => [factKey(fact), fact]));
  let derivedCount = 0;
  let changed = true;

  function addDerived(subject, relation, object, proof) {
    const candidate = makeFact(subject, relation, object, proof, true);
    const key = factKey(candidate);
    if (indexed.has(key) || derivedCount >= MAX_DERIVED_FACTS) return false;
    indexed.set(key, candidate);
    derivedCount += 1;
    return true;
  }

  while (changed && derivedCount < MAX_DERIVED_FACTS) {
    changed = false;
    const snapshot = [...indexed.values()];
    for (const fact of snapshot) {
      if (SYMMETRIC_RELATIONS.has(normalized(fact.relation))) {
        changed = addDerived(fact.object, fact.relation, fact.subject, fact.proof) || changed;
      }
    }

    const byRelation = new Map();
    for (const fact of [...indexed.values()]) {
      const relation = normalized(fact.relation);
      if (!TRANSITIVE_RELATIONS.has(relation)) continue;
      if (!byRelation.has(relation)) byRelation.set(relation, []);
      byRelation.get(relation).push(fact);
    }
    for (const relationFacts of byRelation.values()) {
      const bySubject = new Map();
      for (const fact of relationFacts) {
        const key = normalized(fact.subject);
        if (!bySubject.has(key)) bySubject.set(key, []);
        bySubject.get(key).push(fact);
      }
      for (const first of relationFacts) {
        for (const second of bySubject.get(normalized(first.object)) || []) {
          const proof = [...new Map(
            [...first.proof, ...second.proof].map((item) => [factKey(item), item])
          ).values()];
          changed = addDerived(first.subject, first.relation, second.object, proof) || changed;
        }
      }
    }
  }

  return [...indexed.values()];
}

function queryKnowledgeBase(facts, entity, relation, direction) {
  if (typeof entity !== "string" || !entity.trim()) {
    throw new HttpError(400, "Entity is required.");
  }
  if (direction !== "outgoing" && direction !== "incoming") {
    throw new HttpError(400, "Direction must be outgoing or incoming.");
  }
  if (relation !== undefined && typeof relation !== "string") {
    throw new HttpError(400, "Relation must be a string.");
  }

  const target = normalized(entity);
  const relationTarget = normalized(relation || "");
  return facts.filter((fact) => {
    const entityMatches = direction === "incoming"
      ? normalized(fact.object) === target
      : normalized(fact.subject) === target;
    const relationMatches = !relationTarget || normalized(fact.relation) === relationTarget;
    return entityMatches && relationMatches;
  }).map((fact) => ({
    answer: direction === "incoming" ? fact.subject : fact.object,
    relation: fact.relation,
    inferred: fact.inferred,
    proof: fact.proof
  })).sort((a, b) => a.relation.localeCompare(b.relation) || a.answer.localeCompare(b.answer));
}

function normalizedSet(values) {
  return new Set(values.map(normalized));
}

function evaluateTests(facts, tests) {
  if (!Array.isArray(tests)) throw new HttpError(400, "Tests must be an array.");

  let exactMatches = 0;
  let truePositives = 0;
  let predictedCount = 0;
  let expectedCount = 0;
  const cases = tests.map((test) => {
    if (!test || !Array.isArray(test.expected)) {
      throw new HttpError(400, "Each test needs an expected array.");
    }
    const actual = queryKnowledgeBase(
      facts,
      test.subject,
      test.relation || "",
      test.direction
    ).map((item) => item.answer);
    const expectedSet = normalizedSet(test.expected);
    const actualSet = normalizedSet(actual);
    const exact = expectedSet.size === actualSet.size
      && [...expectedSet].every((value) => actualSet.has(value));
    if (exact) exactMatches += 1;
    for (const answer of actualSet) {
      if (expectedSet.has(answer)) truePositives += 1;
    }
    predictedCount += actualSet.size;
    expectedCount += expectedSet.size;
    return { test, actual, exact };
  });

  const total = tests.length;
  return {
    exactMatches,
    total,
    accuracy: total ? exactMatches / total : 0,
    precision: predictedCount ? truePositives / predictedCount : expectedCount ? 0 : 1,
    recall: expectedCount ? truePositives / expectedCount : predictedCount ? 0 : 1,
    cases
  };
}

async function readJson(req) {
  const contentLength = Number(req.headers["content-length"] || 0);
  if (contentLength > MAX_FILE_BYTES) throw new HttpError(413, "Request body is too large.");

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_FILE_BYTES) throw new HttpError(413, "Request body is too large.");
    chunks.push(chunk);
  }
  if (!chunks.length) throw new HttpError(400, "A JSON request body is required.");

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must contain valid JSON.");
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  const allowed = new Map([
    ["/", "index.html"],
    ["/index.html", "index.html"],
    ["/app.js", "app.js"],
    ["/styles.css", "styles.css"],
    ["/README.md", "README.md"]
  ]);
  const fileName = allowed.get(pathname);
  if (!fileName) {
    sendJson(res, 404, { error: "Not found." });
    return;
  }

  const filePath = path.join(__dirname, fileName);
  fs.readFile(filePath, (error, content) => {
    if (error) {
      sendJson(res, 500, { error: "Could not read the requested file." });
      return;
    }
    const mimeTypes = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".md": "text/markdown; charset=utf-8"
    };
    res.writeHead(200, {
      "Content-Type": mimeTypes[path.extname(filePath)] || "application/octet-stream",
      "Content-Length": content.length,
      "Cache-Control": "no-cache"
    });
    res.end(content);
  });
}

function emptyDocument() {
  return { name: "", sourceFacts: [], allFacts: [] };
}

function loadPersistedDocument(storagePath) {
  let persisted;
  try {
    persisted = JSON.parse(fs.readFileSync(storagePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return emptyDocument();
    throw new Error(`Could not load knowledge base from ${storagePath}: ${error.message}`);
  }

  if (!persisted || typeof persisted.name !== "string" || !Array.isArray(persisted.facts)) {
    throw new Error(`Knowledge base at ${storagePath} has an invalid format.`);
  }
  const sourceFacts = validateFacts(persisted.facts);
  return {
    name: persisted.name,
    sourceFacts,
    allFacts: deriveKnowledgeBase(sourceFacts)
  };
}

function savePersistedDocument(storagePath, document) {
  const payload = {
    version: 1,
    name: document.name,
    facts: document.sourceFacts.map(({ subject, relation, object }) => ({
      subject,
      relation,
      object
    }))
  };
  const temporaryPath = `${storagePath}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(temporaryPath, storagePath);
  } catch (error) {
    try {
      fs.unlinkSync(temporaryPath);
    } catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") {
        throw new Error(`Could not save knowledge base to ${storagePath}: ${error.message}; cleanup failed: ${cleanupError.message}`);
      }
    }
    throw new Error(`Could not save knowledge base to ${storagePath}: ${error.message}`);
  }
}

function createServer(options = {}) {
  const storagePath = options.storagePath || DEFAULT_STORAGE_PATH;
  let currentDocument = loadPersistedDocument(storagePath);

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/api/health") {
        sendJson(res, 200, { status: "ok" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/documents/current") {
        sendJson(res, 200, {
          name: currentDocument.name,
          sourceFactCount: currentDocument.sourceFacts.length,
          allFactCount: currentDocument.allFacts.length,
          facts: currentDocument.sourceFacts.map(({ subject, relation, object }) => ({
            subject,
            relation,
            object
          }))
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/documents") {
        const body = await readJson(req);
        if (typeof body.name !== "string" || !body.name.trim()) {
          throw new HttpError(400, "Document name is required.");
        }
        const sourceFacts = validateFacts(body.facts);
        const nextDocument = {
          name: body.name.trim(),
          sourceFacts,
          allFacts: deriveKnowledgeBase(sourceFacts)
        };
        savePersistedDocument(storagePath, nextDocument);
        currentDocument = nextDocument;
        sendJson(res, 200, {
          name: currentDocument.name,
          sourceFactCount: sourceFacts.length,
          allFactCount: currentDocument.allFacts.length
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/query") {
        const body = await readJson(req);
        const answers = queryKnowledgeBase(
          currentDocument.allFacts,
          body.entity,
          body.relation,
          body.direction
        );
        sendJson(res, 200, { answers });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/evaluate") {
        const body = await readJson(req);
        sendJson(res, 200, evaluateTests(currentDocument.allFacts, body.tests));
        return;
      }
      if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
        serveStatic(req, res, url.pathname);
        return;
      }
      sendJson(res, 404, { error: "Not found." });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = status === 500 ? "Internal server error." : error.message;
      sendJson(res, status, { error: message });
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  createServer().listen(port, "127.0.0.1", () => {
    console.log(`Factline backend listening on http://127.0.0.1:${port}`);
    console.log(`Knowledge base: ${DEFAULT_STORAGE_PATH}`);
  });
}

module.exports = {
  createServer,
  deriveKnowledgeBase,
  evaluateTests,
  loadPersistedDocument,
  queryKnowledgeBase,
  savePersistedDocument,
  validateFacts
};
