# Screenshots for the WASM Web projection drafts

These are captures of running builds. The image URLs in the draft pull requests use immutable revisions of this branch.

- [Preview shell](wasm-preview.png) and [Kehto](kehto-wasm.png) run the same Snake Scoreboard module with storage and theme. The preview loads a trusted local artifact. Kehto verifies a signed test manifest with an ephemeral key.
- The module is 1,250,052 bytes with SHA-256 `e21d63179f697853ed2c490c41fa59119cdd9afc54fa2b22fe1af5f156ebff39`. The [build source](https://github.com/napplet/wasm/tree/561cc3f7d708a7be5c6aa44ab928cdd1fda20f07/examples/snake) and [Kehto adapter](https://github.com/dskvr/kehto-web/tree/910fb0ab299890939b731de0890561d16ef87434) are under review.
- [Napplet CLI](web-cli.png) shows an actual recorded terminal session using the standalone binary and the pinned toolkit to compile and check the same Snake module.
- [Wubl Studio](wubl-acid.png) and [Acid surfaces](wubl-surfaces.png) show the original and WASM instruments running together in muted headless Chromium with a silent Web Audio sink. The WASM guest is 171,011 bytes with SHA-256 `cc5773c4a0c9ddd3f115f26614a07d1e19eb3c4f1edc0b07db27427f4bb1e117`.
