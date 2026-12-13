# Factline: Document Question Answering

Factline is a local, browser-based prototype for answering university-related questions from an uploaded document without NLP, retrieval-augmented generation (RAG), embeddings, or a language model. Open `index.html` in a browser to run it; extracted document content is processed locally and is not uploaded.

## Approach

The system uses explicit knowledge representation. Each source assertion becomes a triple:

```text
subject | relation | object
```

The query console is a structured question interface: the user supplies an entity, a relation (or any relation), and whether to find its outgoing or incoming links. Exact string matching identifies candidate facts. It deliberately does not interpret unrestricted natural-language questions.

Two declared rule families extend the source knowledge base:

- Symmetry: `collaborates_with(A, B)` or `co_requisite_with(A, B)` entails the reversed relationship.
- Transitivity: `part_of`, `is_a`, and `prerequisite_of` chains entail the corresponding relation between their endpoints.

Every answer is labeled as a source fact or an inference, and inferred answers display their supporting source facts. When no fact matches, the system returns no answer rather than inventing one. This is a small, explainable forward-chaining rule engine; it fits a corpus whose relationships can be expressed explicitly as triples.

## Accepted documents

- CSV with `subject`, `relation`, and `object` header columns.
- JSON as an array of `{ "subject": "...", "relation": "...", "object": "..." }` records, an array of three-value arrays, or an object containing a `facts` array.
- TXT or Markdown with one `subject | relation | object` triple per line. Blank lines, `#` comments, and Markdown table separators are ignored.
- PDF and DOCX text extraction, when the document contains explicit pipe-delimited triples. PDF and DOCX readers are loaded from a CDN, so those two formats require an internet connection.

The input is a structured fact document, not arbitrary prose. A PDF or DOCX can be uploaded, but it must contain explicit triples; extracting relationships from ordinary prose would require language processing and is intentionally outside this design. Common document formats are supported, not every possible binary file. Files are limited to 20 MB and 5,000 unique source facts; inference is capped at 5,000 derived facts.

## Run

Run the dependency-free backend and static server:

```bash
npm start
```

Then open `http://127.0.0.1:3000`. Set `PORT` to use another port. The backend exposes `GET /api/health`, `POST /api/documents`, `POST /api/query`, `POST /api/evaluate`, and `GET /api/documents/current`.

Uploaded facts are saved to `knowledge-base.json` in the project root:

```text
C:\Users\Admin\Desktop\web.ai\knowledge-base.json
```

The backend loads this file when it starts, so the knowledge base remains available after a restart. The file contains the source facts; inferred facts are regenerated from them.

You can also open `index.html` directly in a modern browser for browser-only mode. PDF and DOCX extraction and the optional font stylesheet use CDN resources; CSV, JSON, TXT, and Markdown processing work locally without them.