**English** · [Русский](README.ru.md)

# <img src="docs/favicon.ico" alt="Somaco" height="40" align="middle"> Somasync

A desktop app (Windows, macOS) for **Somaco (Holcim), Romania**: accounting of reinforcing steel by heat — Consum consumption is distributed over heats, element blocks go to Sarjele, used-up heats are marked in Probe; the product sheet from Betsy gets the signatures and the laboratory result.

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

Tabs on Home: **Atelier**, **Calitate** (remembered, locked while watching). The former Laborator workplace is now part of Calitate: its table, the lab technician’s signature and writing the result live there (saved paths and the signature are carried over).

| | Atelier | Calitate |
|---|---|---|
| Tables | Consum, Sarjele, Probe | Laborator (.xlsx or .xls, the coefficients table) |
| Storage | this computer, network drive, Google Drive, Devices | this computer, network drive; the Betsy reports folder |
| Links, rules, manual links | yes | no |
| Signatures (Advanced) | none | technologist, lab technician and workshop — three in a row, “Replace” and “Remove” icons right of the name, a click on the preview opens it full-window |
| Start (watching) | Consum → Sarjele and Probe | Betsy view: the board selection to the journal |
| “Write” (next to Start, tray) | none yet | product sheet of the Betsy selection → DOCX with the signatures and the laboratory result (Windows) |
| Migration | IDs of Sarjele blocks | none: the table is read as is |
| Check in Storage | sheets: Decont Lunar, year, projects | the folder for the sheets; table header: Rc decofr. and Rc transf. |

Calitate has its own storage; the network drive account is shared. “Write to files” — Atelier only.

“Write” is first in the queue: if another run is going (e.g. reading the table), it waits for it to end, marked “Next: …”, and nothing else starts in between; watching gives way to it — a Betsy check in progress is interrupted, new ones come after “Write”. Cancelled while queued — “Write” does not start.

### The laboratory table (Calitate)

The app only reads the table — as is; it is not watched — “Write” reads it.

- **File:** `.xlsx` (ExcelJS) or `.xls` Excel 97–2003 (`engine/XlsReader.ts`: its own reading of the compound document and BIFF8 records — cell values only); which one — by the first bytes of the file. A password-protected .xls or one older than Excel 97 — an error with the reason.
- **Result cell:** strength, bulletin number and date are in one cell, as the lab technician writes them: `33.3↵1158B/03.11.2026` (`LaboratorBook.parseResult`). “Rci transf.” and “Rc transf.” are filled the same — the second one is taken. A cell with a typo (“37..5”, “18.08.02026”) is not parsed — the row has no result.
- **Advanced → “Read the table”** (`engine/laborator/LaboratorReader.ts`): a copy to `backup/Laborator`, then the latest entry (bottom row with Rc decofr. filled: strength, Nr.bul., Data) and the lab technician’s signature go to the journal.
- **A table split by the former migration** (“Nr.bul.” right of “Rc decofr.”) is not read: an error with the reason — bring back the original `Laborator Orig.xlsx`. The migration itself is gone.

### The laboratory result in the product sheet (part of “Write”)

The printed sheet gets the strength, the date and the lab technician’s signature from the laboratory table (`engine/betsy/LabResult.ts`). Betsy builds pages from positioned frames, so fields are found by position (`engine/betsy/`).

- **Which result** (`BetsyReport.ts`, `LAB_ROWS`): Armat sheet — “Rc decofr.” into row 6 (“Rezistenta betonului la decofrare”), Prec sheet (“PRECOMPRIMAT” in the title) — “Rc transf.” into row 7 (“…la transfer”).
- **Row in the table** (`engine/laborator/LabMatch.ts`): the same element (`PO08-TIP1` = end of “Denum elem. pref.” + “Simbol”: `PREDALE POD PO 08` + `TIP 1`), the result cell has strength, Nr.bul. and Data, Data within 3 working days before “TURNAT LA” (weekends not counted, “Data turn. elem.” not used). Of several — with the sheet’s series (a range, `968:982`, is understood too), then the project, then the latest Data.
- **The row:** strength instead of the dots before “N/mm2” (also when the dots are split by a line break, and when a cell is one run with line breaks), date in “Data”, the lab technician’s signature in “Semnatura”.
- **No result** (no table set, reachable or recognized, no row for the element): the sheet is still printed and signed, the journal shows a warning with the reason.
- **Safety:** a copy of the table to `backup/Laborator` (the table is not changed); the result is saved in one write with the signatures and checked after it.

### Printing from Betsy (Calitate → “Write”, Windows)

The cells selected on the Betsy board are checked and printed to DOCX; Betsy is only read (`engine/betsy/print/`).

- **Driver** (`windows/`): C# in Windows PowerShell 5.1 with the same COM UI Automation as pywinauto; built once in the temporary folder (for Calitate — in the background once the window has loaded; that driver is kept for “Start”, so watching does not start a second PowerShell); named pipe, keys via `SendInput`. Nothing to install.
- **In advance** (`EngineRunner.standby`, `BetsyUi.prepare`): while the operator reads the “Print?” question, the engine is already running as a standby (`--standby`): it starts the driver, finds the Betsy window, the status bar, the Print button and the board with its cells — reading only, no mouse, keys or focus — and waits. “Yes” — the print takes it (line `go` on stdin, the engine answers `@@go`) and checks the board page key (place of the board, first cell and scroll bars): the same — only the colours are sampled. Refused — the standby is closed; does not fit, died or did not answer in 5 s — a normal start.
- **Start:** the operator’s mouse is locked until the end (Esc cancels); cursor to the screen centre; the Somasync window is hidden until the result; Betsy is brought to the front.
- **Cursor** moves only for a real action: all selected cells visible and green — from the centre straight to the click on Print; a tooltip or hover highlight under it spoils the snapshot — it goes where it is needed next (to the scroll bar if the board has to be paged, otherwise to Print) and the board is sampled again; while the board is paged it stays on the scroll bar.
- **Search in the Betsy window** (`BetsyScreen.survey`): Betsy answers a children query in 10–15 ms, so the status bar, the board and the Print button come from one walk over elements that have their own Windows window (~20 queries instead of three walks of ~60) and are found once per window; the place of the Print button and of the board is re-read with one query. Time of the survey, cell list and colour snapshot — in “Details”.
- **Checks** (`SelectionChecks.ts`; any failure — no printing): board — Pcs ≥ 1, cells = Pcs, all green, not covered (cells under another window count only while not all selected ones are found; right after the snapshot, before the reports; more selected than visible — the board is paged with its scroll bar, Page Down then Page Up, until all are found, and returned to where it was; Betsy may freeze for seconds while scrolling — after each scroll the board, report or template list is awaited until what is visible changes, up to 20 s, the board also until it is repainted; nothing changed — an error, not “end of the table”); Reinforcement order — rows = Pcs, the same Project No, Element, Description, PlasaKG, LaminatKG, ToronKG; Production order — rows = Pcs, the same Project Name, Element, Description, C1, Vol, “Sr No” (`1,021 of 1,242` — thousands with a comma) consecutive, without repeats, one batch.
- **Printing** (`BetsyUi.ts` over `BetsyScreen`, `BoardReader`, `PrintMenu`, `ReportReader`, `DocxExport`; Betsy names, report columns, templates, waits, pauses, step limits — `BetsySpec.ts`): template by ToronKG (> 0 — “…Prec TM”, else “…Armat TM”) → Print label → Preview → Export Document ▸ DOCX File (hover; a click exports to PDF) → Save As → “No” → Preview closed.
- **The sheet** (`FisaDocx.ts`): `Betsy report 01.12.2026-14.05.33 3f9a1c.docx` (time with dots — Windows forbids colons); first element kept, series as a range (`628:637`), DoP removed, matched against the selection; copy — `backup/Betsy`.
- **Barcode (DoP)** — the element ID in Betsy: DoP of every element of the printed sheet, read before it is removed; in the journal — “Barcode and Serie” as a collapsed table sorted by series (expands), series and DoP of each element — also in “Details”. The board does not give it: in “Mould Layout: Status” the cell text has no barcode, and the hover tooltip has no text for UI Automation.
- **Signatures** (`FisaSignature.ts`, `FISA_SIGNERS`): in “Semnatura” of the responsible person’s lines — the technologist’s into “Inginer controlul calitatii” / “Ing. Calitate” (Armat 1, 2, 3, 5, 7, 8, Prec 1, 2, 3, 6, 8, 9), the workshop’s into “Sef atelier carcase armatura” (Armat 2, 9, Prec 2, 10), the lab technician’s — into the laboratory result row; checked after writing; not chosen — its lines stay unsigned (a warning).
- **Watchdog:** every step has a time limit, as in `run.py`; “Details” shows step durations.
- **Cancel:** “Write” → “Cancel” (tray — “Cancel writing”, while printing — Esc); stops at the next safe step, a pressed “Save” is finished; not stopped in 30 s — terminated.
- **Sounds:** start, tick, end, a buzz on error; Advanced → System → “Writing sounds”.
- **Start** — view only.

### Signatures

Advanced of Calitate (`host/SignatureService.ts`): a PNG with a transparent background (margins trimmed, kept in `signatures/`). All three signatures go into the product sheet, so they live in one block, three in a row: the technologist, the lab technician and the workshop, each with its own preview and “Replace” (circular arrows) and “Remove” icons at the right edge of the name, their names in tooltips. A click on the preview opens the signature full-window, as the photo viewer of the mobile app (`components/ui/ImageViewer.tsx`): on a white checkered sheet, “Smaller”, “Larger”, “Reset”, the mouse wheel or trackpad pinch, a double click, dragging when zoomed; closed with the cross or Esc (the workshop’s signature chosen earlier in Atelier stays). Atelier has no signatures. Frames and images of the sheet — `engine/betsy/FrameDocument.ts`.

## Table storage

The tables must exist; each storage has its own set.

- **This computer** — paths to the tables.
- **Network drive** (SMB, `host/SmbShare.ts`) — account and location; “Test connection” mounts the share: `net use \\server\share` (Windows), `mount volume smb://…` (macOS). The password is encrypted (DPAPI / Keychain).
  - The server is required; user and password — unless “Without authorization” (current system account); the shared folder is optional.
  - The server is checked first (TCP 445/139 or `server:port`); errors are plain text by system error number.
  - Tables on the drive are unavailable until it is connected; watching connects it itself.
- **Betsy reports** (Calitate) — above the table: the folder where “Write” puts the product sheet. A path per storage.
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
- **Backups** — `backup/` next to the files: `Atelier/Consum`, `Atelier/Probe`, `Atelier/Sarjele`, `Laborator`, `Betsy` (product sheets). Restore — Advanced → “Restore from backup”; old `backups/` copies stay in the list. Every write — sync, create sheets, restore, phone tags, ID migration — goes through the same guard (`engine/FileGuard.ts`): open in an editor — not written; lock; changed meanwhile — not written; backup; temporary file with a check (`engine/SafeSave.ts`).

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
  engine/               engine without Electron or React: planning, books, writing, lab (tags), laborator (the lab table; .xls — `XlsReader.ts`), betsy (product sheet: printing, signatures, laboratory result)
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
| The latest Laborator entry is the bottom filled row | an entry inserted higher is not the latest |
| The Laborator result is parsed from the cell text (`33.3↵1158B/03.11.2026`) | a typo in the cell — the row has no result (the sheet goes without it, the journal shows why) |
| An .xls file is read by its own BIFF8 reader (`engine/XlsReader.ts`) | rare kinds (Excel 95, password) are not read — an error with the reason; checked on the real table |
| The result row of the sheet and the Laborator row are found by position, element code and a 3-working-day window | another layout, a code typo or a Data outside the window — the sheet has no result (the journal shows the reason) |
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
