const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_SOURCE_FACTS = 5000;
const MAX_DERIVED_FACTS = 5000;
const TRANSITIVE_RELATIONS = new Set(["part_of", "is_a", "prerequisite_of"]);
const SYMMETRIC_RELATIONS = new Set(["co_requisite_with", "collaborates_with", "collaborates", "related_to"]);

let sourceFacts = [];
let allFacts = [];
let sourceName = "";
let toastTimer;
let backendAvailable = false;

const elements = {
  sourceName: document.querySelector("#source-name"),
  sourceMeta: document.querySelector("#source-meta"),
  factCount: document.querySelector("#fact-count"),
  entityCount: document.querySelector("#entity-count"),
  relationCount: document.querySelector("#relation-count"),
  entityInput: document.querySelector("#entity-input"),
  entityOptions: document.querySelector("#entity-options"),
  relationSelect: document.querySelector("#relation-select"),
  directionSelect: document.querySelector("#direction-select"),
  preview: document.querySelector("#query-preview-text"),
  answerList: document.querySelector("#answer-list"),
  resultCount: document.querySelector("#result-count"),
  factsBody: document.querySelector("#facts-body"),
  tableFooter: document.querySelector("#table-footer"),
  toast: document.querySelector("#toast"),
  fileInput: document.querySelector("#file-input")
};

function normalized(value) {
  return String(value).trim().toLocaleLowerCase();
}

function factKey(fact) {
  return [fact.subject, fact.relation, fact.object].map(normalized).join("\u0000");
}

function makeFact(subject, relation, object, proof, inferred = false) {
  return { subject: subject.trim(), relation: relation.trim(), object: object.trim(), proof, inferred };
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted && character === '"' && text[index + 1] === '"') {
      field += '"';
      index += 1;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (character === "," && !quoted) {
      row.push(field.trim());
      field = "";
    } else if ((character === "\n" || character === "\r") && !quoted) {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      field = "";
    } else {
      field += character;
    }
  }
  if (quoted) throw new Error("The CSV contains an unclosed quoted field.");
  row.push(field.trim());
  if (row.some(Boolean)) rows.push(row);
  if (rows.length < 2) throw new Error("The CSV needs a header row and at least one fact.");

  const headers = rows[0].map(normalized);
  const positions = ["subject", "relation", "object"].map((name) => headers.indexOf(name));
  if (positions.some((position) => position < 0)) {
    throw new Error("CSV headers must include subject, relation, and object.");
  }
  return rows.slice(1).map((values) => positions.map((position) => values[position] || ""));
}

function parseTextTriples(text) {
  const triples = [];
  const lines = text.split(/\r?\n/);
  const factPrefix = /^(?:F\d+\s+)?FACT:\s*/i;
  const hasFactRecords = lines.some((line) => factPrefix.test(line.trim()));
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index].trim();
    if (hasFactRecords && !factPrefix.test(rawLine)) continue;
    const line = rawLine.replace(factPrefix, "");
    if (!line || line.startsWith("#") || !line.includes("|")) continue;
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells[0] === "" && cells.at(-1) === "") cells.splice(0, cells.length, ...cells.slice(1, -1));
    if (cells.length !== 3 || cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
    if (cells.map(normalized).join("|") === "subject|relation|object") continue;
    triples.push(cells);
  }
  return triples;
}

function parseDocument(text, extension) {
  if (extension === "json") {
    const parsed = JSON.parse(text);
    const records = Array.isArray(parsed) ? parsed : parsed.facts;
    if (!Array.isArray(records)) throw new Error("JSON must be an array of facts or an object with a facts array.");
    return records.map((record) => {
      if (Array.isArray(record)) return record.slice(0, 3);
      return [record.subject, record.relation, record.object];
    });
  }
  if (extension === "csv") return parseCsv(text);
  return parseTextTriples(text);
}

async function extractDocumentText(file, extension) {
  if (extension === "pdf") {
    if (!window.pdfjsLib) throw new Error("PDF reader is unavailable. Check your internet connection and reload the page.");
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    const pdf = await window.pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const pages = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const { items } = await page.getTextContent();
      const lines = new Map();
      for (const item of items) {
        if (!item.str.trim()) continue;
        const y = Math.round(item.transform[5]);
        if (!lines.has(y)) lines.set(y, []);
        lines.get(y).push({ x: item.transform[4], text: item.str });
      }
      pages.push([...lines.entries()].sort((a, b) => b[0] - a[0])
        .map(([, itemsOnLine]) => itemsOnLine.sort((a, b) => a.x - b.x).map((item) => item.text).join(" "))
        .join("\n"));
    }
    return pages.join("\n");
  }
  if (extension === "docx") {
    if (!window.mammoth) throw new Error("DOCX reader is unavailable. Check your internet connection and reload the page.");
    const result = await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    return result.value;
  }
  return file.text();
}

function validateTriples(triples) {
  const seen = new Set();
  const facts = [];
  for (const triple of triples) {
    if (!Array.isArray(triple) || triple.length !== 3 || triple.some((value) => typeof value !== "string" || !value.trim())) continue;
    const fact = makeFact(triple[0], triple[1], triple[2], null);
    const key = factKey(fact);
    if (!seen.has(key)) {
      seen.add(key);
      facts.push(fact);
    }
  }
  if (!facts.length) throw new Error("No valid facts found. Each fact needs a subject, relation, and object.");
  if (facts.length > MAX_SOURCE_FACTS) throw new Error(`Documents may contain at most ${MAX_SOURCE_FACTS} unique facts.`);
  for (const fact of facts) fact.proof = [fact];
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
          const proof = [...new Map([...first.proof, ...second.proof].map((item) => [factKey(item), item])).values()];
          changed = addDerived(first.subject, first.relation, second.object, proof) || changed;
        }
      }
    }
  }
  return [...indexed.values()];
}

function updateKnowledgeBase(facts, name) {
  sourceFacts = facts;
  allFacts = deriveKnowledgeBase(sourceFacts);
  sourceName = name;
  elements.sourceName.textContent = name;
  elements.sourceMeta.textContent = facts.length ? "Imported document · local only" : "Awaiting university document";
  elements.factCount.textContent = `${sourceFacts.length} fact${sourceFacts.length === 1 ? "" : "s"}`;

  const entities = new Map();
  const relations = new Map();
  for (const fact of sourceFacts) {
    entities.set(normalized(fact.subject), fact.subject);
    entities.set(normalized(fact.object), fact.object);
    relations.set(normalized(fact.relation), fact.relation);
  }
  elements.entityCount.textContent = entities.size.toLocaleString();
  elements.relationCount.textContent = relations.size.toLocaleString();
  elements.entityOptions.replaceChildren(...[...entities.values()].sort((a, b) => a.localeCompare(b)).map((entity) => {
    const option = document.createElement("option");
    option.value = entity;
    return option;
  }));
  const previousRelation = elements.relationSelect.value;
  elements.relationSelect.replaceChildren(new Option("Any relation", ""));
  for (const relation of [...relations.values()].sort((a, b) => a.localeCompare(b))) {
    elements.relationSelect.add(new Option(relation, relation));
  }
  if ([...relations.values()].some((relation) => normalized(relation) === normalized(previousRelation))) {
    elements.relationSelect.value = previousRelation;
  }
  renderSourceFacts();
  updatePreview();
}

function renderSourceFacts() {
  const visible = sourceFacts.slice(0, 12);
  elements.factsBody.replaceChildren(...visible.map((fact) => {
    const row = document.createElement("tr");
    for (const value of [fact.subject, fact.relation, fact.object, sourceName]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  }));
  elements.tableFooter.textContent = sourceFacts.length > visible.length
    ? `Showing ${visible.length} of ${sourceFacts.length} source assertions`
    : `${sourceFacts.length} source assertion${sourceFacts.length === 1 ? "" : "s"}`;
}

function queryKnowledgeBase(subject, relation, direction) {
  const target = normalized(subject);
  const relationTarget = normalized(relation);
  return allFacts.filter((fact) => {
    const entityMatches = direction === "incoming" ? normalized(fact.object) === target : normalized(fact.subject) === target;
    const relationMatches = !relationTarget || normalized(fact.relation) === relationTarget;
    return entityMatches && relationMatches;
  }).map((fact) => ({
    answer: direction === "incoming" ? fact.subject : fact.object,
    relation: fact.relation,
    inferred: fact.inferred,
    proof: fact.proof
  })).sort((a, b) => a.relation.localeCompare(b.relation) || a.answer.localeCompare(b.answer));
}

function updatePreview() {
  const subject = elements.entityInput.value.trim() || "[entity]";
  const relation = elements.relationSelect.value || "any relation";
  const direction = elements.directionSelect.value === "incoming" ? "related from" : "related to";
  elements.preview.textContent = `${subject} · ${relation} · ${direction}`;
}

async function renderQuery() {
  if (!sourceFacts.length) {
    showToast("Import a university document first.", true);
    return;
  }
  const subject = elements.entityInput.value.trim();
  if (!subject) {
    showToast("Enter an entity to query.", true);
    elements.entityInput.focus();
    return;
  }
  let answers;
  if (backendAvailable) {
    try {
      const response = await apiRequest("/api/query", {
        entity: subject,
        relation: elements.relationSelect.value,
        direction: elements.directionSelect.value
      });
      answers = response.answers;
    } catch (error) {
      backendAvailable = false;
      showToast(`${error.message} Browser-only mode is active.`, true);
    }
  }
  if (!answers) {
    answers = queryKnowledgeBase(subject, elements.relationSelect.value, elements.directionSelect.value);
  }
  elements.resultCount.textContent = `${answers.length} answer${answers.length === 1 ? "" : "s"}`;
  if (!answers.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = "No matching fact was found. <strong>No answer</strong> is preferable to an unsupported guess.";
    elements.answerList.replaceChildren(empty);
    return;
  }
  const cards = answers.map((item, index) => {
    const card = document.createElement("article");
    card.className = "answer-card";
    card.style.animationDelay = `${Math.min(index, 6) * 35}ms`;
    const main = document.createElement("div");
    main.className = "answer-main";
    const relation = document.createElement("span");
    relation.className = "answer-relation";
    relation.textContent = item.relation.replaceAll("_", " ");
    const value = document.createElement("div");
    value.className = "answer-value";
    value.textContent = item.answer;
    main.append(relation, value);
    const kind = document.createElement("span");
    kind.className = `answer-kind ${item.inferred ? "inferred" : "source"}`;
    kind.textContent = item.inferred ? "INFERRED" : "SOURCE FACT";
    const proof = document.createElement("div");
    proof.className = "proof";
    proof.textContent = item.inferred
      ? `Rule proof · ${item.proof.map((fact) => `${fact.subject} — ${fact.relation} → ${fact.object}`).join("; ")}`
      : `Document fact · ${item.proof[0].subject} — ${item.proof[0].relation} → ${item.proof[0].object}`;
    card.append(main, kind, proof);
    return card;
  });
  elements.answerList.replaceChildren(...cards);
}

function showToast(message, error = false) {
  window.clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.toggle("error", error);
  elements.toast.classList.add("visible");
  toastTimer = window.setTimeout(() => elements.toast.classList.remove("visible"), 3000);
}

async function apiRequest(pathname, body) {
  const response = await fetch(pathname, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || "The backend request failed.");
  return payload;
}

async function restoreBackendDocument() {
  try {
    const response = await fetch("/api/documents/current");
    if (!response.ok) throw new Error("Could not read the saved knowledge base.");
    const document = await response.json();
    if (!document.facts.length) return;
    updateKnowledgeBase(document.facts, document.name);
    backendAvailable = true;
  } catch (error) {
    backendAvailable = false;
    if (window.location.protocol !== "file:") {
      showToast(error.message || "Could not restore the saved knowledge base.", true);
    }
  }
}

async function importFile(file) {
  if (!file) return;
  if (file.size > MAX_FILE_BYTES) {
    showToast("That document is larger than 20 MB.", true);
    return;
  }
  const extension = file.name.split(".").pop().toLowerCase();
  if (!["csv", "json", "txt", "md", "pdf", "docx"].includes(extension)) {
    showToast("Choose a PDF, DOCX, CSV, JSON, TXT, or Markdown document.", true);
    return;
  }
  try {
    const text = await extractDocumentText(file, extension);
    const parsed = parseDocument(text, extension);
    const facts = validateTriples(parsed);
    updateKnowledgeBase(facts, file.name);
    try {
      await apiRequest("/api/documents", {
        name: file.name,
        facts: facts.map(({ subject, relation, object }) => ({ subject, relation, object }))
      });
      backendAvailable = true;
    } catch (error) {
      backendAvailable = false;
      showToast(`${error.message} Browser-only mode is active.`, true);
    }
    elements.entityInput.value = "";
    elements.answerList.innerHTML = '<div class="empty-state">Document loaded. Choose an entity and relation to query.</div>';
    elements.resultCount.textContent = "—";
    if (backendAvailable) showToast(`${sourceFacts.length} facts loaded from ${file.name}.`);
  } catch (error) {
    showToast(error.message || "Could not read that document.", true);
  } finally {
    elements.fileInput.value = "";
  }
}

document.querySelector("#ask-button").addEventListener("click", renderQuery);
document.querySelector("#upload-button").addEventListener("click", () => elements.fileInput.click());
document.querySelector("#replace-file").addEventListener("click", () => elements.fileInput.click());
elements.fileInput.addEventListener("change", (event) => importFile(event.target.files[0]));
elements.entityInput.addEventListener("input", updatePreview);
elements.relationSelect.addEventListener("change", updatePreview);
elements.directionSelect.addEventListener("change", updatePreview);
elements.entityInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") renderQuery();
});

updateKnowledgeBase([], "");
restoreBackendDocument();