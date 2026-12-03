**English** · [Русский](README.ru.md)

# <img src="docs/favicon.ico" alt="Somaco" height="40" align="middle"> Somasync

A desktop app (Windows, macOS) for **Somaco (Holcim), Romania**: accounting of reinforcing steel by heat — Consum consumption is distributed over heats, element blocks go to Sarjele, used-up heats are marked in Probe; the laboratory result and the product sheet go to Betsy.

**Interface:** <img src="docs/flags/gb.svg" height="14" alt=""> English · <img src="docs/flags/ro.svg" height="14" alt=""> Română · <img src="docs/flags/tj.svg" height="14" alt=""> Тоҷикӣ · <img src="docs/flags/ru.svg" height="14" alt=""> Русский  
**Stack:** Electron 44 · React 19 · TypeScript · Vite 8 · ExcelJS · i18next

## Screenshots

Demo data: projects, elements and heats are fictitious.

<img src="docs/screenshots/overview.en.webp" alt="Home with the journal, network drive, Devices, Google Drive, Links, Advanced">

```bash
npm run build && node scripts/screenshots/capture.mjs   # retake the screenshots
```

## Contents

- [How it works](#how-it-works)
- [Workplaces](#workplaces)
- [Table storage](#table-storage)
- [Devices](#devices)
- [Rules of operation](#rules-of-operation)
- [Manual links: links.json](#manual-links-linksjson)
- [Development](#development)
- [Structure](#structure)
- [Known risks](#known-risks)
- [License](#license)
- [AI disclosure](#ai-disclosure)

## How it works

```mermaid
flowchart LR
  consum@{ shape: doc, label: "Consum<br/>monthly consumption" } --> engine["Engine"]
  delivered@{ shape: doc, label: "Probe otel<br/>heats delivered" } --> engine
  phones@{ shape: doc, label: "Probe copy in Google Drive<br/>tags from phones" } --> engine
  engine --> sarjele@{ shape: doc, label: "Sarjele<br/>element blocks by heat" }
  engine --> used@{ shape: doc, label: "Probe otel<br/>used-up heats, tags" }
  engine --> ids@{ shape: doc, label: "Consum<br/>element IDs" }
```

| File | Contents |
|---|---|
| **Consum** (sheet “Decont Lunar”) | consumption for the month: projects, elements, kg of steel per material code |
| **Sarjele din elemente** | a sheet per project, a block per element: heats and kg |
| **Probe otel** | delivery log; a used-up heat is filled yellow |

1. **Watching** — a saved Consum (time and size changed) starts the engine.
2. **Reading** — deliveries from Probe, write-offs from Sarjele, consumption from Consum.
3. **Linking** — element → Sarjele block: ID (`NI-0004`), registry, manual link, similar name; otherwise a new block.
4. **Plan** — heat remainder = delivered − written off; consumption goes over heats of the same Ø and form.
5. **Writing** — backup, Sarjele, Probe, IDs in Consum, check.

Each run is a card on Home: Written, Plan only, No changes, Postponed, Cancelled, Error. Settings, `log.txt`, `links.json` — in `%APPDATA%\Somasync\` (Windows) or `~/Library/Application Support/Somasync/` (macOS).

**Data safety:** trial mode; a backup before every write, restore in Advanced; writing through a temporary file with a check; a file open in an editor is not written — the write waits. Processing is local; files go only to Google Drive, when it is the storage.

## Workplaces

Tabs on Home: **Atelier**, **Laborator**, **Calitate** (remembered, locked while watching).

| | Atelier | Laborator | Calitate |
|---|---|---|---|
| Tables | Consum, Sarjele, Probe | Laborator.xlsx | none (Betsy only) |
| Storage | this computer, network drive, Google Drive, Devices | this computer, network drive | this computer, network drive |
| Links, rules, manual links | yes | no | no |
| Signature (Advanced) | coordinating engineer | lab technician | inspector and workshop |
| Start (watching) | Consum → Sarjele and Probe | latest entry of Laborator.xlsx | Betsy view: the board selection to the journal |
| “Write” (next to Start, tray) | not set up yet | Rc decofr. (Armat) or Rc transf. (Prec), Data, signature → row 6 or 7 of the Betsy report | product sheet of the Betsy selection → DOCX (Windows) |
| Migration | IDs of Sarjele blocks | Nr.bul. and Data into own columns | — |
| Check in Storage | sheets: Decont Lunar, year, projects | header: Rc decofr. and Rc transf., each with Nr.bul., Data | the folder for the sheets |

Laborator and Calitate have their own storage; the network drive account is shared. “Write to files” — Atelier only.

### Laborator

- **Watching** (`engine/laborator/LaboratorReader.ts`): on Start and every change of `Laborator.xlsx` — a copy to `backup/Laborator`, then the latest entry (bottom row with Rc decofr., Nr.bul. or Data) and the lab technician’s signature go to the journal. Once — Advanced → “Read the table”.
- **Migration** (Advanced → “Trial / Actual migration”): Nr.bul. and Data from “Rc decofr.” and “Rc transf.” (`32.8↵1B/09.01.2026`) and from “Nr.bul./Data” (`1B/05.02.2026`) move into own columns; strength — a number, date — an Excel date; merges, widths, filter and print area move along. “Rci transf.” and “Rc transf.” are filled the same — the second one is split, the first stays. Typos (“37..5”) stay and are listed in “Need attention”. The original stays as `Laborator Orig.xlsx` (taken — `Laborator Orig 2.xlsx`, …); a table split before without “Rc transf.” is split once more — only that column; a fully split table is not changed.

### Betsy report (Laborator → “Write”)

The report — chosen manually or the latest `.docx` of the reports folder (Storage). Betsy builds pages from positioned frames, so fields are found by position (`engine/betsy/`).

- **Which result** (`BetsyReport.ts`, `LAB_ROWS`): Armat sheet — “Rc decofr.” into row 6 (“Rezistenta betonului la decofrare”), Prec sheet (“PRECOMPRIMAT” in the title) — “Rc transf.” into row 7 (“…la transfer”). Only that column has to be split.
- **Row in the table** (`engine/laborator/LabMatch.ts`): the same element (`PO08-TIP1` = end of “Denum elem. pref.” + “Simbol”: `PREDALE POD PO 08` + `TIP 1`), strength, Nr.bul. and Data filled, Data within 3 working days before “TURNAT LA” (weekends not counted, “Data turn. elem.” not used). Of several — with the report series (a range from Calitate, `968:982`, is understood too), then the project, then the latest Data.
- **The row:** strength instead of the dots before “N/mm2” (also when the dots are split by a line break, and in a DOCX straight from Betsy, where a cell is one run with line breaks), date in “Data”, the lab technician’s signature in “Semnatura”; writing again replaces it.
- **Safety:** copies to `backup/Laborator` and `backup/Betsy`; a report open in Word or changed during the run is not written; checked before and after replacing.

### Printing from Betsy (Calitate → “Write”, Windows)

The cells selected on the Betsy board are checked and printed to DOCX; Betsy is only read (`engine/betsy/print/`).

- **Driver** (`windows/`): C# in Windows PowerShell 5.1 with the same COM UI Automation as pywinauto; built once in the temporary folder (for Calitate — in the background at launch); named pipe, keys via `SendInput`. Nothing to install.
- **Start:** cursor to the screen centre, then straight to Print; the operator’s mouse is locked until the end (Esc cancels); the Somasync window is hidden until the result; Betsy is brought to the front.
- **Checks** (`SelectionChecks.ts`; any failure — no printing): board — Pcs ≥ 1, cells = Pcs, all green, not covered (right after the snapshot, before the reports; more selected than visible — the board is paged with its scroll bar, Page Down then Page Up, until all are found, and returned to where it was; Betsy may freeze for seconds while scrolling — after each scroll the board, report or template list is awaited until what is visible changes, up to 20 s, the board also until it is repainted; nothing changed — an error, not “end of the table”); Reinforcement order — rows = Pcs, the same Project No, Element, Description, PlasaKG, LaminatKG, ToronKG; Production order — rows = Pcs, the same Project Name, Element, Description, C1, Vol, “Sr No” (`1,021 of 1,242` — thousands with a comma) consecutive, without repeats, one batch.
- **Printing** (`BetsyUi.ts` over `BetsyScreen`, `BoardReader`, `PrintMenu`, `ReportReader`, `DocxExport`; Betsy names, report columns, templates, waits, pauses, step limits — `BetsySpec.ts`): template by ToronKG (> 0 — “…Prec TM”, else “…Armat TM”) → Print label → Preview → Export Document ▸ DOCX File (hover; a click exports to PDF) → Save As → “No” → Preview closed.
- **The sheet** (`FisaDocx.ts`): `Betsy report 01.12.2026-14.05.33 3f9a1c.docx` (time with dots — Windows forbids colons); first element kept, series as a range (`628:637`), DoP removed, matched against the selection; copy — `backup/Betsy`.
- **Signatures** (`FisaSignature.ts`, `FISA_SIGNERS`): in “Semnatura” of the responsible person’s lines — the inspector’s into “Inginer controlul calitatii” / “Ing. Calitate” (Armat 1, 2, 3, 5, 7, 8, Prec 1, 2, 3, 6, 8, 9), the workshop’s (the signature from Advanced of the Workshop workplace) into “Sef atelier carcase armatura” (Armat 2, 9, Prec 2, 10); checked after writing; not chosen — its lines go without it (a warning).
- **Watchdog:** every step has a time limit, as in `run.py`; “Details” shows step durations.
- **Cancel:** “Write” → “Cancel” (tray — “Cancel writing”, while printing — Esc); stops at the next safe step, a pressed “Save” is finished; not stopped in 30 s — terminated.
- **Sounds:** start, tick, end, a buzz on error; Advanced → System → “Writing sounds”.
- **Start** — view only. Advanced → “Trial print” — checks and template without “Print label”.

### Signatures

Advanced of each workplace (`host/SignatureService.ts`): a PNG with a transparent background (margins trimmed, kept in `signatures/`). The lab technician’s signature goes into row 6 or 7 of the Betsy report, the inspector’s and the workshop’s — into the product sheet (frames and images — `engine/betsy/FrameDocument.ts`).

## Table storage

The tables must exist; each storage has its own set.

- **This computer** — paths to the tables.
- **Network drive** (SMB, `host/SmbShare.ts`) — account and location; “Test connection” mounts the share: `net use \\server\share` (Windows), `mount volume smb://…` (macOS). The password is encrypted (DPAPI / Keychain).
  - The server is required; user and password — unless “Without authorization” (current system account); the shared folder is optional.
  - The server is checked first (TCP 445/139 or `server:port`); errors are plain text by system error number.
  - Tables on the drive are unavailable until it is connected; watching connects it itself.
- **Betsy reports** — above the tables: the reports folder or, with “Manual”, one report; for Calitate — the folder for printed sheets. A path per storage.
- **Google Drive** — sign-in in the browser (OAuth for desktop apps, PKCE, `127.0.0.1`), a folder link and table names. The tables are processed in a local copy (`<app data>/drive/<folder id>/`) with the same `<table>.lock` locks as the mobile app; the previous version goes to `backups` on the server; a table changed during a run is not overwritten.

Google Cloud setup (once; the same project as the mobile app — [build guide](https://github.com/muhammad-halimov/somascan/blob/main/guides/BUILD.md#google-drive-oauth-clients)):

1. [Google Cloud Console](https://console.cloud.google.com/) → Library → **Google Drive API** → Enable.
2. Google Auth Platform → Data access → `https://www.googleapis.com/auth/drive`; Audience → Test users (External, “Testing”).
3. Clients → Create client → **Desktop app** → Download JSON.
4. Save it as `google-oauth.json` in the project root (not in the repository) — the build embeds it. Or `SOMASYNC_GOOGLE_CLIENT_ID` / `SOMASYNC_GOOGLE_CLIENT_SECRET`, or `google-oauth.json` in the app data folder.

## Devices

When the tables are on this computer or a network drive and phones have no access to the company network, the mobile app writes tags to a **copy of Probe in Google Drive**, and Somasync moves them into Probe (Storage → Devices; `host/PhoneBridge.ts`, `engine/ProbeBridge.ts`).

- On by default; the switch, folder and copy name are locked.
- The copy is checked every 15 s while watching with writing (MD5).
- New tags (hidden sheet `somascan-journal`) are appended to Probe as the phone would write them; then Probe replaces the copy.
- Probe open in Excel — the transfer waits. A tag whose heat is already in Probe is skipped with the reason.

**Firebase Firestore** (optional, locked) — instant transfer: the phone updates `somascan-bells/<channel>` (SHA-256 of “folder id/copy name”), the app checks at once. Only the time is stored; checking the copy remains the fallback.

Setup (once; details — the mobile app [build guide](https://github.com/muhammad-halimov/somascan/blob/main/guides/BUILD.md#firebase-firestore)):

1. [Firebase console](https://console.firebase.google.com/) → add Firebase to the Google Cloud project.
2. Firestore Database → create (Standard) → Rules: below → Publish.
3. Project settings → General: project ID and Web API key (not a secret — access is set by the rules).
4. Enter them on the computer (Storage → Devices) and on the phones (Settings → Storage → Google Drive).

The free quota (50,000 reads and 20,000 writes a day) is more than enough.

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /somascan-bells/{channel} {
      allow get: if channel.size() == 64;
      allow create, update: if channel.size() == 64 && request.resource.data.keys().hasOnly(['at']);
    }
  }
}
```

## Rules of operation

- **Modes.** Trial writes nothing; writing — “Write to files” on Home or “Actual run” in Advanced. Start enables watching.
- **Migration** (once, for a hand-kept Sarjele): blocks get IDs without distribution. Trial → “Need attention” on Links → actual.
- **Consum.** Sheet `Decont Lunar`; columns by headers (ELEMENT, “ID sync”); consumption — AK…AZ (code row 9, Ø row 7, form row 8: “bob” — Bobina, else Bara); data from row 10; formulas by their saved result.
- **New month.** From `LUNA <MONTH> <YEAR>`; a new Consum is a copy of the previous one, IDs move with it.
- **Projects.** Processed when linked to a Sarjele sheet (Links) or with “Connect new projects automatically”.
- **Heats.** “From the last one used” starts from the last written heat. Not enough steel — “— NO STOCK —”, not written. Yellow is removed only from heats the app filled (hidden sheet `sync-journal`).
- **Service data.** “ID sync” in Consum and “Model ID” in Sarjele are hidden; IDs — hidden sheet `sync-registry` in Sarjele.
- **Backups** — `backup/` next to the files: `Atelier/Consum`, `Atelier/Probe`, `Atelier/Sarjele`, `Laborator`, `Betsy` (reports and product sheets; Calitate has no tables). Restore — Advanced → “Restore from backup”; old `backups/` copies stay in the list. Every write — sync, create sheets, restore, phone tags, lab migration, Betsy report — goes through the same guard (`engine/FileGuard.ts`): open in an editor — not written; lock; changed meanwhile — not written; backup; temporary file with a check (`engine/SafeSave.ts`).

## Manual links: links.json

Sets the block of a Consum element when automatic linking is impossible or wrong. The drop-down on Links writes the same file; open it from Advanced → “Manual links (links.json)”.

```json
{
  "PETRA DATE|ST_100": "ST_100.110",
  "PETRA DATE|ST_110": "@new",
  "NORD INFRA|GRINDA 7": "@skip"
}
```

| Value | Action |
|---|---|
| `"block title"` | write to this block (until the element has an ID) |
| `"@new"` | create a new block (until the element has an ID) |
| `"@skip"` | never process the element |

Key — `PROJECT|element` (case and extra spaces ignored). Order: `@skip` → ID in Consum → registry in Sarjele → links.json → similar name → new block. Invalid JSON stops runs; the app never overwrites the file.

## Development

```bash
npm install
npm start          # build and run from the project folder
```

| Command | Purpose |
|---|---|
| `npm run build` | `tsc -b` + window (`dist/`) + engine (`dist-engine/`) + main process (`dist-host/`) |
| `npm test` | all checks (`node:test` + `tsx`) |
| `npm run dist` / `dist:x64` | macOS (Apple Silicon / Intel) → `release/` |
| `npm run dist:win` | Windows x64 → `release/Somasync-<version>-win-x64.zip` |

- **Windows:** unpack anywhere, run `Somasync\Somasync.exe`; no installation.
- **macOS:** unpack, quit Somasync, run `install-macos.command` (first time: right-click → Open): copies to Applications, removes quarantine, signs with the persistent “Somasync Local Signing” key — keychain access is allowed once (“Always Allow”).

Tests use synthetic workbooks (`tests/fixtures.ts`), the empty mobile app log (`tests/fixtures/Probe otel.xlsx`), a fake Google Drive and token server, a fake Betsy and a fake window driver. The plant’s real files are not in the project: before a new engine release, old and new versions are compared on copies of them.

## Structure

```
src/
  app/                  window: tabs, theme, state, Firestore listener, printing sounds
  features/             tabs: run (Home), storage, links, settings (Advanced)
  locales/              texts en / ro / tj / ru
  shared/               shared by window, main process and engine
  host/                 Electron main process: settings, journal, watching, network drive, Google Drive, phones, signatures, Betsy view
  engine/               engine without Electron or React: planning, books, writing, lab (tags), laborator, betsy (reports, printing)
tests/                  checks
```

Conventions: the engine talks only through arguments, the exit code (0 — done, 1 — error, 3 — postponed, 4 — cancelled), a JSON file and stdin (cancel); flags and environment names — `ENGINE_FLAG` / `ENGINE_ENV` in `shared/protocol.ts`, the same on both sides; texts are message codes translated by the window; names and layout of outside files (Betsy, Consum, Sarjele, Probe, laboratory table) live in one table per module (`BetsySpec.ts`, `ConsumBook.ts`, `SarjeleBook.ts`, `LabHeader.ts`, `shared/laborator.ts`), not in the code; the window does not import `host/` or `engine/`, `shared/` imports nothing from them; imports through `@/`; comments in Russian; risky places are marked `РИСК:`.

## Known risks

| What | Consequence |
|---|---|
| Sarjele blocks, Probe and Laborator columns are found by header text | a renamed header — the block, sheet or table is skipped (with the reason) |
| The form in Consum is “bob” in row 8 | a typo changes the form |
| IDs in Consum are written by editing XML | in an unusual file they may not be written (with a warning) |
| A lock file of a crashed editor | writing waits until it is deleted |
| The pause after a Consum change | on a slow network a half-written file may be read |
| Password and Google key without system encryption | stored in `state.json` as base64 (`raw:`) |
| The latest Laborator entry is the bottom filled row; a copy on every change | an entry inserted higher is not the latest; `backup/Laborator` grows within retention |
| Betsy report fields and the Laborator row are found by position, element code and a 3-working-day window | another layout, a code typo or a Data outside the window — nothing is written (the journal shows what was searched) |
| The network drive server check (TCP) | macOS 15+ may ask for Local Network access; without it the check is skipped |
| Writing a tag repeats the mobile app logic (`engine/lab/`) | change together with `features/uploads/xlsx/` in main |
| Printing from Betsy follows Betsy window, menu and button names and the English interface (`BetsySpec.ts`) | another version or language — the step fails (Betsy windows in “Details”) |
| Board cell colours (green, selection overlay) | another palette — the “all green” check fails |
| The board is paged with its scroll bar buttons “Page Down” / “Page Up” | without them the selection beyond the board edge is not found — the “cells = Pcs” check fails |
| Printing moves the mouse and presses keys; the mouse is locked by a low-level hook | the keyboard is not locked; if Windows refuses the hook, printing goes on without it; with different monitor scaling Betsy must be on one monitor |
| Betsy run as administrator | Windows blocks input from a regular program (UIPI) — run Somasync with the same rights |

## License

[Apache License 2.0](LICENSE) © 2026 Muhammad Halimov ([NOTICE](NOTICE)). The names and logos of Somaco and Holcim are trademarks of their owners.

## AI disclosure

The author is responsible for the code, design decisions and maintenance. AI tools were involved in the development of this app.
