# Changelog

## Unreleased

## 0.1.4 - 2026-12-07

Development tooling only. The published plugin code, dependencies and supported Node.js versions are unchanged.

- Upgrade ESLint to 9.39 with a flat config (`eslint.config.mjs`) and the `typescript-eslint` package (8.74). This removes the dev-only `glob` advisory GHSA-c6wh-w8c3-cv3g, so `npm audit` reports no vulnerabilities.

## 0.1.3 - 2026-12-07

- Note the 2026-11-01 live check (one account, four rooms) in the README and in the Sunday test notes.
- Run GitHub Actions checkout and setup-node on their current major versions, which use Node 24.
- Never log response bodies from `auth/auth/login`, `auth/auth/refresh` or `auth/auth/user`; log the status and a short fixed reason instead. Other error snippets are masked before they are shortened, and JSON-escaped copies of the password and tokens are masked too.
- Validate the user id, hub identity and sensor MAC before they go into an LK URL path. The user id and hub identity are URL-encoded; the MAC keeps its colons unless `encodeMac` is on.
- Show a room as faulted in HomeKit (Status Fault, Status Active off) after three poll intervals, and at least 15 minutes, without a fresh reading. It clears on the next good reading.
- When a setpoint write fails, put the Home app target back to the last setpoint LK confirmed and read the room again.
- Require Node.js 22.12 or later, or 24. Node 18 and 20 are end-of-life. CI tests on Node 22 and 24.
- Upgrade Vitest to 5.1.2 (fixes GHSA-5xrq-8626-4rwp and other dev-only advisories) and typescript-eslint to 8.74.
- Pin GitHub Actions to commit SHAs, pin npm 11.21.3 in the release workflow, and give CI read-only repository access.
- Ignore `.env` files, local Homebridge config and OS/editor files in git.

## 0.1.2

Documentation only. First release published by the GitHub Actions trusted publisher.

- The README now leads with installing from the Homebridge plugin search or npm. Building from a git checkout is documented as a way to test unreleased code.

## 0.1.1

- Publish the LK zone name on the thermostat (Name and ConfiguredName) so the Home app shows it while pairing and on iOS 16 and later.
- Keep a rename made in the Home app until the zone name changes in LK. That rename is not written back to LK.
- Name the optional battery and humidity services `<room> Battery` and `<room> Humidity`. The thermostat still reports humidity as well.
- Point the Homebridge funding link at Mats' GitHub, and add a release workflow for npm trusted publishing. Nothing is published by that workflow until the trusted publisher is configured on npmjs.com.

## 0.1.0

First version.

- Homebridge dynamic platform `LkArc` that exposes each LK Systems Arc floor-heating room as a HomeKit thermostat.
- Signs in to `https://link2.lk.nu/`, renews the access token from its JWT expiry, and retries a data call once after a 401.
- Discovers hubs and room sensors from the user structure, then reads measurements from each hub structure with a per-sensor fallback.
- Writes setpoints in tenths of a degree, debounced, clamped to 5–30 °C and rounded to 0.5 °C. A stale cached read just after a write does not snap the HomeKit target back.
