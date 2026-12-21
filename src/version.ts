/**
 * The app's one version constant (Plan 3D decision 17): `/api/health`, `/api/settings` and the
 * settings file use it. It must equal the `version` of packages/cli/package.json and of
 * packages/crypto/package.json (test/worker/health.test.ts compares the three); the root
 * package.json is private and has no `version` field.
 */
export const VERSION = "0.1.0";
