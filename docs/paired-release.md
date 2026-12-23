# Paired release procedure

Use this procedure only as the independent reviewer after approval and a fresh Publish command covering both exact commits, both releases and all three image pins. The preparation run creates none of them.

## Preflight

1. Record the reviewed task revision, both approved commit IDs, expected main bases and SHA-256 of each reviewed release file from Git. Use two clean checkouts of those commits and Python 3.11 or later. Require linear fast-forward ancestry from the expected bases. Compare both remote task tips, both main heads and all targets with the signed-off record again immediately before each write.
2. Run `bash scripts/release.sh 1.3.0 "$READER_SHA" "$READER_NOTES_SHA256"` in Reader and `python3 -B scripts/release.py 2.0.0 "$WEBVIEW_SHA" "$WEBVIEW_NOTES_SHA256"` in WebView. These commands only validate. Neither changes files, commits or channels. Compare the notes in releases/v1.3.0.md and releases/v2.0.0.md with the reviewed text.
3. Verify both lightweight tag names and both release pages, including drafts, are absent. Verify GHCR separately for reader-next:1.3.0, webview-next:2.0.0-lite and webview-next:2.0.0-full. Record the current GitHub Latest releases, channel tags and prior digests. Only a confirmed missing manifest in an accessible repository is free. Stop on errors, uncertainty or collisions. Keep 1.2.7, 1.1.2, latest and every alias intact. Never publish a bare WebView 2.0.0.
4. Check branch rules, Actions availability and package permissions. In each repository require reviewer-controlled Actions variables APPROVED_RELEASE_SHA and APPROVED_NOTES_SHA256 for that product only. Record any prior values. A missing or mismatched value stops publication. Serialize release operations with other maintainers. GHCR has no atomic reservation in this workflow. If exclusive release access cannot be established, stop.

## Integration and images

1. Integrate the exact approved commits by non-forced fast-forward updates. Use a pre-push guard that checks the advertised remote ref and old object against the recorded base and rejects any other update. Standard push then also checks that the advertised ref stayed unchanged. Stop if either head differs. Verify both remote main heads before either tag. Do not generate a merge commit or edit metadata during release.
2. Repeat availability checks. Create only lightweight v2.0.0 in WebView and v1.3.0 in Reader at their respective approved commits. Push each new tag once with a guard requiring a zero previous object. Confirm its remote object and the tag-triggered docker-publish.yml run head SHA before proceeding. Wait for the automatic run. Do not start a parallel manual run. A manual recovery must select the same tag and only a missing edition.
3. Check each child digest and its labels in the production run. Each native build exports one runnable OCI manifest with provenance and SBOM descriptors disabled. Each index uses exactly the two validated platform records for that edition. Compare the registry index digest and downloaded child manifests with the actual production run, keeping rehearsal digests separate. Pull all six platform images by digest on their respective platforms. Repeat isolated startup, version, restart, paired source, authentication and browser smoke checks. Never use live source sites for acceptance.
4. Only after all three indexes pass, create the GitHub Releases with the existing tags, the exact approved notes and explicit non-latest settings. From each matching checkout use the corresponding command below. No release assets or source exports are attached.

```sh
gh release create v2.0.0 --repo 1432433gg/webview-next --verify-tag --latest=false --title "WebView Next 2.0.0 Lite and Full" --notes-file releases/v2.0.0.md
gh release create v1.3.0 --repo 1432433gg/reader-next --verify-tag --latest=false --title "Reader Next 1.3.0" --notes-file releases/v1.3.0.md
```

Read back both titles, bodies, URLs, links and tag targets. Verify all channel snapshots and prior versions again. Restore temporary approval settings after finishing or stopping. Record both heads, tag targets, workflow URLs, release URLs, actual child and index digests and channel comparisons in the task release record. Mark released only when every authorized destination is verified.

## Partial completion

Stop at the first failure and record completed writes and outstanding steps. Keep the task unreleased. Reconcile existing heads, tags, notes, child digests, indexes and aliases against the release record before any retry. Skip exact completed objects. Never overwrite, force, delete or replace a conflict. A manual image run rebuilds children, so require explicit reconciliation and authorization for any different build. Prefer resuming only the failed manifest job with its original child artifacts if still available and the target is confirmed absent. Never rerun a successful manifest against an occupied tag. Obtain fresh approval for changed inputs or destinations through planning and independent review. Recheck the user's authorization before resuming.
