# Kude release checklist

Run **Release Kude → Run workflow** for a private rehearsal. On Windows x64 with the [build tools](../CONTRIBUTING.en.md), Node 24, Git for Windows and WebView2, use `npm ci` and `npm run release:rehearse`. The rehearsal builds in a separate directory under `artifacts`, uses a disposable key and a loopback HTTPS server, and never uploads a release. Do not distribute its binaries.

## Before the first public tag

1. Verify the MIT license in the root and SDK packages. Confirm the public repository name, security contact and default branch. Protect the default branch, release tags and changes to the workflow, installer, lockfiles and signing scripts. Require review before merges and limit release tag creation to maintainers.
2. Before the first signed release, run `npm exec -- tauri signer generate -w <private-path-outside-repository>` on a trusted computer. Use a strong password at the prompt. Keep an encrypted offline backup of the key and password separately. Never put the private key in a commit, artifact or terminal transcript.
3. Before the first signed release, set the repository Actions variable `KUDE_UPDATE_PUBLIC_KEY` to the single line in the generated public key file. In the **release-signing** environment restrict deployments to protected release tags, require review where available, and add environment secrets `TAURI_SIGNING_PRIVATE_KEY` (file contents) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Avoid repository-wide secrets. The update signature covers the ZIP and version. Windows Authenticode signing requires a separate certificate.
4. Pick a higher three-part version than any previous local or public distribution. Align npm, Cargo, Tauri, website, changelog, READMEs and guides. Run **Verify Kude** and rehearse from the reviewed commit. A portable or offline client must run the first online installer once.

## Documentation and website changes

Keep the desktop version unchanged for updates to the website, READMEs and online guides. Merge through a pull request. **Publish website** follows successful main checks and signed releases. Automatic deployments wait for a published release matching the site version, with all required assets. Use a manual main run for recovery. Check the live site and its download links. No release tag or updater signing key is needed. Offline guides remain fixed in existing downloads until the next desktop release.

Before merging documentation changes, review the pages by audience.

- The homepage introduces the product and links to the next action. Keep installer names and URLs in the site build so they track the published assets.
- Keep both READMEs focused on what users can do, the first connection, and system requirements. Link to detailed steps in the docs.
- Follow each task in both languages with the current app labels. Capture changed screens from isolated projects with non-personal sample data. Check the image and caption in the site and both READMEs.
- Run `npm run check:docs` and `npm run smoke:site`. After deployment, check the live languages, first steps, team invitation, relay guide and the version of the public download.

**Verify Kude** always checks the project source and the bilingual site. For a documentation-only change, the desktop gate checks that the site tests passed and the four Windows build and test jobs were skipped. Changes to the application, packaging, dependencies or workflows run the full checks. Manual runs also run the full suite.

## Windows desktop checks

Hosted runners start both editions, verify single-instance behavior, require a renderer-confirmed idle handoff and exercise a portable client over WSS. They do not require a WebView2 debug listener.

Before tagging, build the same revision on a Windows desktop with WebView2. Run `npm run smoke:handoff`, `npm run smoke:island`, `npm run smoke` and `npm run smoke:team -- --packaged --mixed`. Record the results on the PR. These interactive checks require a temporary WebView2 profile with a working loopback CDP endpoint. A hosted handoff check alone does not cover the UI interactions.

## Choose a channel

Use a protected `preview-vX.Y.Z` tag for a signed GitHub prerelease. Both tracks require the release-signing environment and signed, version-bound ZIPs for each edition. Preview clients discover published prereleases via the repository releases API. Never mark a prerelease as Latest. Stable clients only follow `vX.Y.Z` releases. Use a higher, distinct version for the next stable build. A previously installed directory cannot be replaced with a different build of the same version.

## Publish and verify

Push a new `vX.Y.Z` tag at the reviewed default-branch commit. The tag must match the package version exactly. The workflow builds five ZIPs, two standalone setup EXEs and checksums, signs both Windows ZIPs, generates detached signatures, `latest.json` and `latest-lite.json`, and tests the Tauri client over HTTPS. Only the last job can write releases. It downloads the draft and compares every file before making the release latest. Signed packages use the public GitHub Releases feed and require no project relay.

Check the public feed and downloads, then verify the automatic **Publish website** run. From a previous online installation on a clean Windows account, check for updates, save any pending work, restart and confirm the new version, project and gateway. Verify the installer and portable behavior separately. For the first rollout, use two increasing builds on a separate test repository with separate keys before announcing availability.

## Independent relay

Use `npm ci --omit=dev --ignore-scripts` and `npm run package:relay` from a clean checkout to build just the relay in `release/standalone`. No Windows, Rust or Docker toolchain is required on Linux. The stable release also supports an optional Linux image. Set the repository variable `KUDE_PUBLISH_RELAY_IMAGE=true` to publish the tested image to `ghcr.io/<owner>/<repo>-relay:<version>` after a stable release. Confirm package visibility before advertising image downloads.

## Recovery

If verification fails before publication, inspect any draft first. Remove only a confirmed unpublished draft before re-running all jobs. A failure after publication may only mean the feed has not propagated. Inspect the public release and feed before taking action. Never replace files under a published version. Fix forward with a higher version. The workflow blocks changing the key ID of an existing feed. Plan a trusted transition or manual reinstall before changing keys or repository location.

## Installed preview check

The 0.79.0 gateway change requires a manual upgrade from older builds. Before testing the next compatible preview, update the pinned installer and hash in `scripts/installed-update.ps1` to a build with the Rust gateway. Run **Check installed preview update** on a fresh GitHub-hosted Windows runner only for compatible versions. It installs the pinned public build, waits for the actual preview feed, confirms restart through Windows accessibility and checks the new desktop process, UI, shortcut and uninstall record. The check uses no signing keys or debug port. It runs independently from packaging and publishing.
