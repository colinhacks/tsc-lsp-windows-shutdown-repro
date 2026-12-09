On Windows, `tsc --lsp` sometimes never answers `shutdown` when files in the project changed just before it.

`lsp-shutdown.mjs` is a small LSP client that runs `tsc --lsp --stdio` over and over and counts the sessions whose `shutdown` got no reply. The `repro` workflow runs it on `windows-latest`.

```sh
npm install --no-save typescript@next
node lsp-shutdown.mjs 600 writes      # writes three files into the project just before shutdown
node lsp-shutdown.mjs 600 no-writes
```
