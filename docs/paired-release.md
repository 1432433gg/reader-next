# Signed release of Reader 1.3.0 and WebView 2.0.0

This correction replaces the withdrawn unsigned release at the owner's request. Both projects use GitHub-signed commits authored by 1432433gg. Keep the 1.2.7 and 1.1.2 rollback images. Retain both WebView edition tags and use no bare WebView image.

## Checks before integration

1. Verify the owner's authorization, identity, expected main and tag objects, existing draft IDs, exact prior image digests and exclusive release access. Stop on any disagreement. Check each signed commit's parent, full tree, GitHub signature, author and release notes against the reviewed inputs.
2. In clean checkouts run the validation-only release helpers with the explicit version, signed commit and SHA-256 of the final Chinese release file. Check GitHub Actions permissions. Set APPROVED_RELEASE_SHA and APPROVED_NOTES_SHA256 separately in each repository. Set REPLACE_WITHDRAWN_SHA to that same commit only for the authorized replacement. Without it the publisher requires an absent version.
3. Use guarded non-forced fast-forwards for main. Verify both heads. Update each lightweight version tag only from its recorded unsigned target to its signed successor with an exact old-object lease. Verify the tag workflow actor, SHA and results. Never trigger a duplicate build.

## Verification and channels

1. Check each production artifact, child manifest, revision label and two-platform index against the registry. Pull by digest on native linux/amd64 and linux/arm64. Verify startup, authentication, CJK rendering, browser inventory, paired source handling and Reader storage after restart. Use isolated synthetic fixtures.
2. Only after all six pulls and four pairings pass, set APPROVED_READER_INDEX to the verified production Reader index. Dispatch promote-reader.yml at v1.3.0 with that exact digest. Verify Reader latest and 1.3.0 resolve to the same index and the previous numeric images are unchanged.
3. Publish the two existing drafts as stable GitHub Latest releases with the signed tags, version titles and exact Chinese notes. Verify public URLs, author, signature badges, linked commits and both Latest destinations. Restore temporary approval variables.

## Recovery

Stop and record completed and outstanding work on a failure. Preserve all digests. Skip verified destinations and do not overwrite a conflict. Reconcile the original job artifacts before retrying any failed operation. Require authorization for changes outside the recorded replacement. No deployment or installer changes are included.
