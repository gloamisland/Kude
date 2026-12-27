# Contributing to Kude

[简体中文](CONTRIBUTING.md) · [Guide](docs/en/index.md) · [Security](docs/en/security.md)

Reproduce issues with temporary sessions and a separate `TANDEM_HOME`. Use synthetic project data and a disposable Git repository. Keep credentials and private screenshots out of reports.

## Submitting changes

Start a short-lived branch from the latest `main`. Maintainers with write access can branch in this repository. Other contributors should fork it first. Open a pull request against `gloamisland/Kude:main`, explain the changes and tests, and check that CI passes before merging.

## Local development

Use Node.js 24+ and Git. Windows desktop builds require Rust 1.90+, MSVC, the Windows SDK and WebView2. Browser and native UI checks use Edge and PowerShell on Windows.

```sh
npm ci
npm run build
npm test
```

Use `npm run web` for the local development view. The printed session URL carries temporary credentials. The browser development view uses a separate data directory.

## Before submitting

- For desktop changes, run `npm run package:folder`, then `npm run smoke`, `npm run smoke:handoff` and `npm run smoke:island`.
- For Git changes, build and run `npm run smoke:knowledge`. For multi-member work, package the app and run `npm run smoke:team`.
- For gateway or relay changes, check local delivery, offline recovery, TLS and host permissions.
- For a new guide page, add its counterpart under `docs/en` and register its title in `scripts/site.mjs`. Run `npm run check:docs` and `npm run smoke:site`. Check navigation, search and theme in both languages.

Explain how to reach the changed feature, what success looks like and what happens after cancellation or failure. Include redacted narrow and wide screenshots for UI changes. Report sensitive issues privately.
