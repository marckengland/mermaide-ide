# Companion SDK security update proposal

Status: approved by the user and applied on 2026-11-04. The selected mobile workspace audit reports zero vulnerabilities; the actual Expo/Hermes export and Xcode iOS Simulator build and UI tests have passed. The final independent review is complete, its two material findings have passing regressions, and `npm run check:full -- --ide` passes (9m 42s). The selected mobile audit does not cover the separate Code-OSS dependency trees, whose rebuild emitted audit warnings; those require their own triage. The proposal and pre-install evidence below are retained as history.

Task 18.1's approved Expo 57 dependency set produces 13 vulnerable dependency entries in the mobile workspace audit. These include inherited entries for the [Zod collection-memory advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), [glob cancellation advisory](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4), [minimatch amplification advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249), and [deepmerge prototype-poisoning advisory](https://github.com/advisories/GHSA-gcqx-w48m-w2h4). The entry count includes affected parent packages; it is not 13 distinct vulnerabilities.

## Proposed exact changes

Update only the mobile workspace's SDK and matching native modules. Expo 58.0.23's published bundled-module manifest specifies these versions:

| Package | Current | Proposed |
|---|---|---|
| expo | 57.0.26 | 58.0.23 |
| react-native | 0.86.3 | 0.88.1 |
| react | 19.2.8 | 19.3.0 |
| expo-camera | 57.0.6 | 58.0.14 |
| expo-notifications | 57.0.21 | 58.1.8 |
| expo-secure-store | 57.0.4 | 58.0.2 |
| expo-crypto | 57.0.3 | 58.0.7 |

All seven packages are MIT licensed. Existing desktop and CLI React pins stay at 19.2.8. The protocol, encryption, and QR package versions stay unchanged.

The SDK update alone leaves five inherited moderate entries. Add scoped overrides for two patched packages, both BlueOak-1.0.0 licensed:

```json
{
  "@expo/cli": { "glob": "14.0.2" },
  "@expo/fingerprint": { "glob": "14.0.2", "minimatch": "11.0.1" }
}
```

These selectors affect the Expo toolchain. They do not globally replace other consumers' versions. Compatibility of the changed glob major must be verified with the Expo configuration, bundling, and native build steps.

## Evidence and tradeoff

On 2026-11-04, an isolated package-lock resolution of this exact proposed set passed `npm audit --package-lock-only --omit=dev --json` with zero vulnerabilities at every severity. Resolution used `--ignore-scripts`; no proposed code was installed or executed, and project pins have not changed.

Expo 58 and several matching native release lines are younger than the repository's normal age gates. Approval therefore includes exact, documented R46.2 security age exceptions for the affected Expo/native pins. React 19.3.0 satisfies the ordinary release-line age gate. Exact pinning, license checks, and all other dependency checks remain required.

The update removes the observed advisory paths and uses Expo's matching SDK/native versions. It increases regression risk by adopting newer native release lines and scoped glob overrides. The mobile workspace must pass its actual build checks before this proposal becomes accepted evidence.

## Execution after approval

1. Update the seven mobile pins, add the scoped overrides and exact security-age justifications, and regenerate the lock with install scripts disabled.
2. Check that existing workspace pins and unrelated locked versions remain intact. Run the selected-workspace audit, dependency policy, license check, and inventory generator.
3. Verify Expo configuration and production JavaScript bundling, then run the available native client build. Record missing SDK/device/signing prerequisites honestly.
4. Complete task 18.1's focused tests, one final review, standard check, full platform/IDE check, strict spec validation, and documentation updates.

No paid service, account creation, real push send, or Git publication is authorized by this dependency proposal. Core and relay implementation can continue while approval is pending.
