# AGENTS.md

SPA that looks up EUDAMED medical devices by SRN, plus a small Node server that serves it and proxies EUDAMED. UI defaults to English, with Spanish and Portuguese available. Not a git repository (no history/diff/undo) — change files deliberately.

## Run and verify

- `node server.js` → http://localhost:3000. Port is hardcoded; the SMTP/digest settings are optional env vars.
- No `package.json`, install step, build, lint, test, or typecheck. Verification = load the page and run single and batch searches, then switch language and reload. There are no fixtures/mocks: calls hit live EUDAMED and need internet.
- Files are served with `Cache-Control: no-store`; reloading picks up HTML/JS edits without restarting. Restart only for `server.js` changes.

## Layout

- `index.html` — the entire app: markup, CSS, and all JS inline (~1500 lines). Vanilla ES5 style (`var`, function declarations) with `async/await`; no framework, modules, or bundler. Tailwind + SheetJS come from CDNs.
- `server.js` — static file server, `/api/proxy?url=...`, `POST /api/report`, and the weekly digest scheduler. Any file in the repo root is directly servable except `/data/`; there is no route table.
- `novedades.html` — changelog page with its own copy of the changelog data and a small, separate dictionary for its chrome only.
- `countries.json` — negative string country ID → name, fetched on load into `TRANSLATIONS.PLACED_ON_THE_MARKET_ID`.
- `Scripts Excel/` — archived Apps Script experiments, not part of the app. `Script1.txt` is readable reference but uses a different upstream endpoint (`devices/udiDiData`); `Script2.txt` is corrupted (quotes/brackets stripped) and must not be copied as working code.

## EUDAMED integration

- The browser never calls EUDAMED directly (CORS). Everything goes through `fetchRetry` → `/api/proxy?url=<encoded-url>`.
- Adding an upstream host requires editing the `allowed` array in `server.js`; only `ec.europa.eu` and `api.datalake.sante.service.ec.europa.eu` pass (exact hostname, no subdomains).
- Two API generations are mixed: Data Lake `.../eudamed/udi?MF_SRN=...&format=json&api-version=v1.0` for device rows (`data.value`, paginated via `data.nextLink`), and `ec.europa.eu/tools/eudamed/api/{eos,basicUdiData,actors}` for address and operator VAT/EORI/trade-register data.
- As of 30/11/2026 DG SANTE shows a "Service Availability Notification – EUDAMED API": `/eudamed/udi` is down for a service disruption and should be restored. In the live APIM definition only `/actors` and `/reference` remain (the published Swagger YAML still lists `/udi`). `fetchDevicePage()` detects the 404, flips `deviceSource` to `'ui'` and uses `ec.europa.eu/tools/eudamed/api/devices/udiDiData` (Spring `content` page + `last`) via `normalizeUiDevice()`. It re-probes the official endpoint at the start of a new search every `OFFICIAL_RECHECK_MS` (5 min) and switches back automatically once it responds. UI calls go through `uiFetch()` — serialized, 1.5 s apart, cached, and never retried — because that host returns 429 for machine traffic and each retry extends the block. It surfaces `Retry-After` from the proxy as a translated wait message, and also treats the anti-bot's 200-with-empty-unpaged-page response as throttling. `PRIMARY_DI` is not a server-side filter there, so it is matched locally for at most `MAX_UI_PAGES` pages. Addresses come from the still-live Data Lake `/actors` endpoint first, with `/eos` as fallback.
- When `fetchDevicePage()` flips to the UI fallback, `showFallbackWarning()` reveals the yellow `warning.fallback` banner above the single/batch processing blocks. It stays until `hideFallbackWarning()` runs at the start of the next search or the page is reloaded; it is not dismissed when the status bar auto-hides or when the official API recovers mid-search. A 429 calls `handleUiRateLimit()`: it sets `uiBlockedUntil` from the upstream `Retry-After`, rewrites the banner with `warning.rateLimit` including the wait seconds, and `uiFetch()` rejects immediately during that cooldown so no further requests are sent. `startSearch()`/`startBatchSearch()` short-circuit while blocked, keeping previous results on screen; a rate-limited failure shows the waiting text instead of a false "no results".
- `fetchRetry`: 5 attempts total (initial + 4 retries), backoff 500/1000/2000/4000 ms; retries only on 429 and 5xx — other 4xx fail immediately. Pass `{ publicApi: true }` for `ec.europa.eu` calls: those get a single attempt and a translated rate-limit error, because retrying extends the upstream block. Keep the throttling: `BATCH_MS = 200` between pages, 5 parallel batch workers, or 1 when `batchConfig.parallel` is false. EUDAMED returns 429 when hammered.
- EUDAMED SRNs are uppercase. Batch Excel import detects lowercase and opens `upper-modal`; `autoUpper` converts silently, but `autoUpperSilent` only suppresses the prompt without converting. Same trap for `autoDedup` vs `autoDedupSilent`.

## Internationalization (UI only)

- `I18N` dictionaries in `index.html` cover `es`, `en`, `pt`; `LANG` defaults to `en` and is persisted in `localStorage` as `eudamed_lang`. The language selector is `#lang-select` in the header beside the changelog link; changing it immediately writes the key and calls `location.reload()` via `changeLanguage()`. It is no longer in the settings modal, and Reset defaults does not change it. `novedades.html` reads the same key and translates only its chrome.
- Static text uses `data-i18n="key"` (textContent) and `data-i18n-placeholder` / `data-i18n-title`; `applyI18n()` applies them on load. Generated UI (status, errors, logs, settings HTML, modals) calls `t(key, params)` with `{n}`-style interpolation. Never add raw user-facing Spanish/English strings.
- Theme is separate from language: `eudamed_theme` stores `light` (default, the original white header) or `dark` (gradient header plus dark surfaces). `#theme-toggle` in the header calls `toggleTheme()` and applies the `theme-dark` body class in place, without reloading. `index.html` and `novedades.html` each carry their own copy of the theme CSS and theme JS — keep them in sync. Header colors use semantic `.hdr-*` classes so one markup works in both themes.
- Only chrome and field labels are translated. `TRANSLATIONS` (coded EUDAMED values), `BOOLEAN_FIELDS` (`Yes`/`No`), `countries.json`, and all API `languageIso2Code=en` calls stay in English by design.
- `eudamed_available_fields` now stores only field keys; labels are derived by `fieldLabel()` at load time. Do not persist localized labels, and keep the reader able to accept the old `{key,label}` format.

## Bug reports and weekly digest

- The bug-report UI is disabled in v5.3.2 (`REPORT_ENABLED = false` in `index.html`): the floating button is hidden on both pages and `?report=1` no longer opens the modal. The server-side endpoint and digest remain in place but receive no UI submissions. All strings still come from `report.*` keys in each `I18N` dictionary.
- `POST /api/report` accepts JSON `{subject, details, contact?, meta:{version,lang,theme,page,ua}}`, rate-limits to 5 reports/hour per IP, caps the body at 16 KB, and appends a text block to `data/reports.log`. `/data/` is explicitly blocked by the static server — never remove that guard.
- The weekly digest runs from `server.js`: next Monday 09:00 local time, SMTP over implicit TLS (port 465), pending reports since `data/last-digest.txt`. If the server was off at 09:00, it sends a catch-up on the next start. There is no review panel; read `data/reports.log` or the email.
- SMTP settings are env vars only: `SMTP_HOST` (default `smtp.gmail.com`), `SMTP_PORT` (must be `465`), `SMTP_USER` (Gmail address), `SMTP_PASS` (app password), `SMTP_FROM` (defaults to `SMTP_USER`), `REPORT_TO` (recipient, defaults to `SMTP_USER`). Without user/pass the digest stays disabled. No secrets belong in the repo; see `CONFIGURACION.md`.

## Editing landmines

- Rows are positional arrays: `[SRN, ...DEFAULT_FIELDS values]`. `getVisibleCols` maps default field `i` to `row[i + 1]`. `buildRow` (single) and `buildBatchRow` (batch) must stay in sync with `DEFAULT_FIELDS`, table rendering, and both Excel exports.
- MF_ADDRESS has two paths: single uses global `manufacturerAddress` from `fetchAddress`; batch uses the per-SRN `addr` argument to `buildBatchRow`. `searchByField` (field-only searches) never calls `fetchAddress`, so its address column is empty.
- `rawItems` / `batchRawItems` must stay index-aligned with `results` / `batchResults`. Optional columns (`__VAT`, `__EORI`, `__TRADE_REGISTER`, `MF_ADDRESS`, discovered fields) are resolved lazily by `getExtraValue(rawItems[idx], key)`.
- Operator data is fetched after rows are built and cached by SRN in `fetchActorCache`, so VAT/EORI/trade-register cells stay empty until `fetchActorInfo` finishes and the table is re-rendered. The official `/actors` VAT lookup always runs; the public-web-API work is skipped unless one of `__VAT`/`__EORI`/`__TRADE_REGISTER` is selected. It picks the path from `deviceSource`: official `data` rows try the documented short `/devices/basicUdiData/{id}` first using `BASIC_UDI_DATA_UUID`; `ui` fallback rows try `/devices/basicUdiData/udiDiData/{id}` first using `basicUdiDiDataUuid`/`basicUdiDiDataUlid`. The other variant is a 404-only fallback, remembered per source + ID in `basicDetailVariant`. It reads VAT/EORI/tradeRegister from `manufacturer.actorDataPublicView`, and only calls `/actors/{uuid}/publicInformation` if those extras are missing.
- New optional fields come from `discoverFields` (first API item in single mode, every item in batch) and are cached in `availableFields` as `{key, label}` objects; only keys are persisted. The settings modal lists them from that array.
- Coded IDs are translated by `TRANSLATIONS` (negative string IDs) and `BOOLEAN_FIELDS` in `translateField`. Display changes belong there, not in row building.
- Batch Excel import treats row 1 as headers, detects the SRN column by header regex then first-data-row pattern (fallback column 0), and imports only values matching `/[A-Za-z]{2}-[A-Za-z]{2,3}-\d/`.
- UI settings persist in `localStorage` (`eudamed_field_settings`, `eudamed_available_fields`, `eudamed_batch_config`, `eudamed_changelog_viewed`, `eudamed_lang`, `eudamed_theme`). Stale values can mask code changes — clear them or use a private window when debugging.
- Files are UTF-8 without BOM. Keep accents as `\uXXXX` escapes in JS strings and HTML entities in markup. User-facing UI text belongs in the dictionaries, not inline in markup or JS calls.
- Version bumps touch four places: header `v5.3.1`, `APP_VERSION`, `CHANGELOG_VERSIONS[0]` in `index.html`, and the newest `CHANGELOG` entry (with date) in `novedades.html`.
