# PDF Compare

Shared static PDF comparison viewer (PDF.js 4.10.38). No server or credentials required for building. Optional GitHub highlight synchronization remains client-side.

## Build for a book

```sh
node scripts/build.mjs /path/to/compare-config.json /path/to/book/docs
```

Example configuration: [tests/pickering.json](tests/pickering.json). All six fields are required. Use a unique stable `storageNamespace` for each book hosted under the same origin. Do not change existing namespaces: Pickering uses `pdf-comparison`, Simeon uses `simeon-pdf-comparison`. Existing localStorage, IndexedDB, JSON sync format and public compare.html addresses are preserved. Never put tokens in configuration.

Build outputs compare.html, highlight-store.mjs and vendor/pdfjs assets (exact npm version, including license). The book repository serves those files at its existing Pages URL. The original and translated PDFs are not copied into this repo.

```sh
npm ci --ignore-scripts
npm test
```

Tests exercise the actual generated application and both legacy namespaces. For a new book add a configuration and run the build during its existing Pages workflow. Use the default branch checkout to obtain the latest shared version. A scheduled build in consuming repositories refreshes published copies without changes to book content.

## Audiobook generator

See [audiobook/README.md](audiobook/README.md) for the shared chapter-based MP3 generator for Pandoc Markdown book repositories. It runs independently of the PDF viewer build.

## Two-person collaboration

Both collaborators must have access to the same highlight repository and a personal
GitHub PAT with Contents read/write permission (never share a PAT). In the viewer's
sync settings, enter the same owner, repository and existing JSON path, but your own
token, and select **Współpraca**. The authenticated GitHub account is obtained from
`GET /user`, using the stable numeric account ID, not a decoded token or typed name.

For example, for `highlights.json`, each account writes only
`highlights.json.users/<numeric-account-id>.json`. The old JSON remains untouched
and is displayed in grey as unattributed read-only history. Your own strokes remain
yellow; the other account's strokes appear blue and are labelled with its login.
The eraser affects only your own strokes. Local databases are isolated by book,
repository, path and account. The old single-person database is not migrated or
deleted. Both users must switch to the new mode to avoid continuing to edit the
old shared file. Remote layers are refreshed every 20 seconds while visible, independently of
uploads. In both write modes, own edits upload only after 90 seconds of
inactivity (restarted by every edit and preserved across reloads), or immediately
when the user clicks the synchronization button. Toasts
confirm uploads only after GitHub acknowledges the write, show errors even
during background synchronization, and announce new remote changes without
repeating unchanged refreshes or identical background failures. GitHub is
not a realtime transport: connection failures or concurrent commits can delay
visibility. Failed writes retain pending changes. Concurrent edits from the same
account on different devices are detected and not overwritten; use separate
accounts for simultaneous work. Existing repository write permissions are not
file-level access control; this is application-level isolation between trusted
collaborators.
