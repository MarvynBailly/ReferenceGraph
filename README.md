<p align="center">
  <img src="public/favicon.svg" width="64" alt="RefGraph logo" />
</p>

<h1 align="center">RefGraph</h1>

<p align="center">
  <strong>Recursive reference explorer</strong> — visualize citation networks from DOIs, PDFs, and Zotero.
</p>

<p align="center">
  <img src="docs/assets/graph-view.png" alt="RefGraph graph view" width="720" />
</p>

## What it does

Paste a DOI, upload a PDF, or connect your Zotero library — RefGraph fetches every reference, resolves them through CrossRef, and renders the citation network as an interactive graph. Double-click any reference to recursively expand it as a new paper.

<p align="center">
  <img src="docs/assets/doi-input.gif" alt="Adding a paper by DOI" width="720" />
</p>

## Views

RefGraph provides five ways to explore your citation data:

<p align="center">
  <img src="docs/assets/views-tour.gif" alt="Switching between views" width="720" />
</p>

| View | Description |
|------|-------------|
| **Graph** | Force-directed network showing papers and their references. Shared references appear as larger blended nodes. Paper-to-paper citation links are highlighted. |
| **Timeline** | Temporal distribution of references across a zoomable axis. Each paper gets its own color-coded lane. |
| **Tree** | Hierarchical citation tree showing parent-child relationships. Recursively expanded papers branch into their own subtrees. |
| **Overlap** | Discover shared references across your papers — find the foundational works that connect different research threads. |
| **List** | Searchable flat list of all references grouped by paper. |

<p align="center">
  <img src="docs/assets/overlap-view.png" alt="Overlap analysis showing shared references" width="720" />
</p>

## Features

- **DOI lookup** — paste one or many DOIs, references are fetched from CrossRef
- **PDF upload** — extract references from PDFs via a configurable API proxy
- **Zotero integration** — guided setup wizard to import from your Zotero library
- **Recursive exploration** — double-click any reference node to expand it as a full paper
- **Shared reference detection** — automatically finds and highlights overlapping citations
- **Year filtering** — filter references by publication date range
- **Graph controls** — adjust repulsion, link distance, node size, label style
- **Search & highlight** — search across all views, highlight matching nodes in the graph
- **Resizable sidebar** — drag to resize or collapse entirely
- **Dark theme** — designed for extended reading sessions

## Quick start

```bash
git clone https://github.com/marvynbailly/ReferenceGraph.git
cd ReferenceGraph
npm install
npm run dev
```

Open `http://localhost:5173` and paste a DOI to get started.


### Zotero

Click the Zotero tab in the sidebar and follow the guided setup wizard. You'll need your Zotero User ID and a read-access API key — the wizard walks you through creating both.

## Tech stack

- [React 19](https://react.dev/) — UI
- [D3.js 7](https://d3js.org/) — force graph, tree layout, timeline
- [Vite 8](https://vite.dev/) — dev server and build
- [CrossRef API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/) — DOI resolution and reference metadata
- [Zotero API](https://www.zotero.org/support/dev/web_api/v3/start) — library import

## License

[ISC](LICENSE)
