/**
 * Single source of truth for the running build. Printed as the first line of
 * every boot so the Render log always answers "which commit is live?", and shown
 * in the footer of every page so a user reporting a bug can name the build.
 *
 * Bump rules (SemVer, MAJOR.MINOR.PATCH):
 *   - PATCH (0.12.0 -> 0.12.1): bug fixes, wording, refactors, no behaviour change.
 *   - MINOR (0.12.0 -> 0.13.0): a new feature, page, table or integration.
 *   - MAJOR (0.12.0 -> 1.0.0): a breaking change, a new required env var, or any
 *     schema change that needs a manual step on the host.
 *
 * The displayed form keeps MAJOR.MINOR for readability: V.0.12 means 0.12.0,
 * with an implicit PATCH of 0. The package version carries the full triplet.
 */
export const SITE_VERSION = 'FPCS-WEB V.0.13';

export function printVersionBanner() {
  console.log('========================================');
  console.log(`  ${SITE_VERSION}`);
  console.log(`  ${new Date().toISOString()}`);
  console.log('========================================');
}
