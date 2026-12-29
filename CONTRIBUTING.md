# Contributing to DAVE

Thanks for considering a contribution.

## Ground rules

- All source code, comments, commit messages, documentation and website files are in **English**.
- Arabic UI text belongs only in the translation file (`app/src/ui/locales.js`).
- Keep the application **desktop-only** (Linux x86_64 / Electron). Do not add mobile layouts or mobile targets.
- Follow Semantic Versioning. Bump the version with `scripts/bump-version.sh` according to the size of your change:
  - `major` — breaking or structural change
  - `minor` — backward-compatible feature
  - `patch` — backward-compatible fix
- Add a short entry to `CHANGELOG.md` with every user-visible change (also included in GitHub releases).
- Do not commit downloaded runtime binaries (`app/resources/bin`, `app/resources/widevine`) or tokens.

## Development

```bash
cd app
npm ci
../scripts/fetch-electron.sh
../scripts/fetch-deps.sh
npm start
```

Run the checks before opening a pull request:

```bash
cd app
node --check src/main.js
node --check src/ui/renderer.js
node --check src/ui/player.js
./node_modules/electron/dist/electron --no-sandbox . --ui-test
./node_modules/electron/dist/electron --no-sandbox . --audit
```

## Reporting bugs

Open an issue with the template. Include the version (visible in the top bar / Settings) and steps
to reproduce. Questions and feature ideas are welcome in issues and discussions.

## License

By contributing you agree that your contributions are licensed under
**GPL-3.0-or-later** (see `LICENSE`).
