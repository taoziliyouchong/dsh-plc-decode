# dsh-plc-decode

<img src="assets/icon-180.png" width="96" align="right" alt="dsh-plc-decode">

[中文](README.md) | **English**

In DSH, decode CoDeSys, Delta DVP, Siemens S7-200 SMART, and Omron CX-Programmer PLC projects and common HMI projects into readable code, text ladders, semantic indexes, and structured tables, with controlled edits, post-edit checks, hidden software open verification, and a sidebar program viewer.

**All three decoded programs can now be partially modified** — every write goes to a new file and the original is kept:

- **CoDeSys / LeadSysStudio `.project` (program and variables)**: edit text lines, remove declarations, adjust records, keep task call entries in sync, clear persistent variables in all three places, add a real Action object to an existing PROGRAM, and batch parse, compare and sort PLC addresses. Ships the `codesys-edit-workflow` spec and reference implementations (`quick_edit.py`, `st_edit.py`, `add_action.py`, `persistent_clean.py`, `addr_compare.py`), post-edit static checks, and an actual-open check that uses the local LeadSys Studio to verify the project and register an openable marker.
- **Delta WPLSoft `.dvp` (device comments, equal-length records and template-based new networks)**: `dvp-edit` rewrites GBK device comments (variable names, notes), swaps equal-length 5-byte records inside the program grid at an exact hit count (same-kind registers, bits, constants), or adds one network from an isomorphic row template of the same project (line-table steps and the header used-grid byte count are updated, with optional cell swaps inside the new row only and optional comment updates). Static post-edit verification is included.
- **Siemens S7-200 SMART `.smart` (variable labels, comments, LAD networks)**: `smart-edit` offers four controlled actions — write a section comment, add one variable label for an unnamed VW address, edit an existing LAD network (insert a series normally-closed contact or change an integer constant argument), and add a new network at the end of a POU (clone an existing network, or synthesize a single-row rung of series contacts followed by a SET/RESET coil from the project's own templates). The result is decompressed, re-parsed and checked against untouched regions before success is reported.

In addition, `dpa-edit` rewrites existing control variable addresses in Delta DIAScreen `.dpa` files to a new file and audits them. `hmi-autoresize` turns off per-control "auto-resize by text" settings in HMI projects. HMI text tables and label libraries can be edited too: `fstudio-edit`, `wincc-edit` and `ebpro-edit` handle FStudio element texts and text-library tables, WinCC project text export tables, and EBpro `.lbl` text label libraries (see Editing projects). The same plugin row also covers HMI project decoding: screens, controls, tags and addresses; for Weintek EasyBuilder Pro it reads the compiled output and decodes screens, text objects, alarm events and text-library entries; for Delta DIAScreen it decodes screens, elements, addresses, texts, the picture bank and the embedded SQLite database.

**Read-only by default, edits are controlled**: decoding, diffing and checking never modify source files; program edits, `.dpa` address edits and HMI text write-backs use file-level reads and writes only, start or close no engineering software, and write to a new file by default while keeping the original (in-place EBpro label-library writes must be turned on explicitly and keep a `.bak` automatically). Specs, criteria, reference implementations and dedicated tools ship with the package — what to change is your decision. Keep your own backup first, run the post-edit checks; software open verification defaults to a hidden window (`plc-hidden-open` / `hmi-hidden-open` / `codesys-open-check`), and compilation and behaviour are still confirmed by a person. The headless (`--noUI`) script interface is used for read-only diagnostics only; changes not listed here are not promised (see Known limits).

**Undisturbed operation**: AI interacts with engineering software in a hidden window by default — actual-open checks run on a temporary copy on an isolated hidden desktop, never switching desktops, taking focus, simulating keyboard/mouse input or reading/writing the clipboard; the check refuses when the same software is already running and only touches windows and processes it started itself. A visible window is used only when you explicitly ask for it. Entry points: `plc-hidden-open`, `hmi-hidden-open` (skill `hidden-open-workflow`).

## Supported files

| Header | Format | Decoder |
|---|---|---|
| `50 4B 03 04` (ZIP) | CoDeSys V3.5 / LeadSysStudio `.project` (incl. Leadshine) | Bundled Python script: unpack → string table → restore POU ST sources |
| `57 01 01 00` | Delta WPLSoft / ISPSoft `.dvp` | Bundled Python script: file structure / section comments / device comments / instruction table |
| `53 48 33 00` (SH3) | Siemens S7-200 SMART `.smart` | Embedded Node decoder: blocks / instruction records / operands / user and system symbol tables |
| `44 45 4D 00` (DEM) | Siemens S7-200 SMART `.smartlib` | Embedded Node decoder: library variables and comment stream |
| Text starts with `CXProgVer:="…"` and contains `ResourceCount:=`; or a PKWARE DCL header (byte 0 in 0/1, byte 1 in 4/5/6) decodes to that text | Omron CX-Programmer `.cxp` / `.cxt` | Embedded Node decoder: PKWARE DCL decompression + native text parsing → report / quick-read / variables / instructions / mnemonic reference / semantic index / record |

> Leadshine LeadSysStudio saves CoDeSys-format `.project` files; they decode through the same path: ST sources go to `pous/<POU>.txt`, and `/codesys-check` runs an equivalent compile check (struct members, array bounds, calls, address uniqueness, undeclared symbols).

The Omron branch is pure Node with no Python dependency: `.cxp` is a PKWARE DCL (implode) stream decompressed into a CX-Programmer native text project (first line `CXProgVer:="1.x"`); `.cxt` is the same text uncompressed. Mnemonics are copied per rung as written (`@` rising and `%` falling prefixes preserved), variable comments are attached to operands, and system password values are never written to reports, records or the decompressed text copy (masked there). When the source variable table holds several comment records for one address, `变量表.tsv` copies each row as written and all operand/report comments are kept in source order (separated by `／`); the report lists these addresses in section 3. No ladder graphics or series/parallel drawing is restored, no instruction semantics are inferred, and the source file is never modified. An offline mnemonic reference ships in `assets/omron/ref/` and is used to check whether each mnemonic belongs to the current CX-Programmer vocabulary (the legacy SYSWIN table is kept for compatibility reference only); query it with `node assets/omron/instruction-ref.mjs stats | lookup <mnemonic...> | list [prefix]`.

### HMI projects

| File | Brand | Decoded |
|---|---|---|
| `.hmismart` | Siemens WinCC flexible SMART (Smart Line) | Database direct read: screens / objects / texts (with screen attribution) / tags, plus object-tag bindings, event script references, alarm references and job/schedule references; without a local LocalDB it falls back to a binary scan that yields only object names and unattributed texts; sibling `{{GUID}}.data` still adds tag names, control names, binding candidates and the type table |
| `.fsprj` or a folder containing `HMI\Frame` | Flexem FStudio | Screens / controls / control addresses (from `HMI\System\fs2.s3db` and `Bin\fshmi.bin`) |
| `.nbp` | Omron NB-Designer | Screens / controls / addresses (XML) |
| `.mcp` / `.mcgs` | MCGS / LSTP Studio | Screens / tags / alarms / strategies (Access database) |
| `.emtp` / `.exob` | Weintek EasyBuilder Pro | Screens / text objects / alarm events / text library (the `.emtp` body is encrypted; the plugin reads the compiled `.exob` of the same project) |
| `.dpa` | Delta DIAScreen | Screens / elements / states / address bindings / texts / picture bank / embedded SQLite database (container = BMP thumbnail + gzip, body is XOR-ed INI) |

## Install

Prerequisites:

- DSH desktop app (the plugin runs inside DSH; the Node version follows DSH);
- Python 3.9+ for `.project` / `.dvp` decoding and editing (standard library only, no `pip install`): the plugin config `python` or environment variables `PLCDECODE_PYTHON` / `DSH_PYTHON` come first, otherwise the DSH bundled runtime, then `py -3`, then `python` on `PATH`;
- Python is not needed for `.smart` / `.smartlib`;
- `.hmismart` database reading needs SQL Server LocalDB (WinCC flexible SMART ships the `WINCCFLEX2022` instance; `MSSQLLocalDB` is tried next; with neither, decoding falls back to a binary scan);
- building the screen｜text Excel needs Python `openpyxl`;
- HMI text editing tools need Python 3.9+ with `openpyxl`; `.xls` files additionally need `xlrd`/`xlwt`, and reading/writing WinCC `.xls` may need local Excel or LibreOffice Kit (set `WINCC_LO_KIT` / `WINCC_LO_NODE` to the cli.js and node paths);
- requires DSH >= 0.3.0-rc.2.

```sh
dsh plugin --profile web add github:taoziliyouchong/dsh-plc-decode
```

Restart DSH afterwards. The plugin has no npm runtime dependencies.

## Usage

### Tools (invoked by the model)

| Tool | Purpose |
|---|---|
| `plc-decode` | Unified entry: detect the PLC formats by header/content and dispatch (including Omron `.cxp`/`.cxt`); args `file`, optional `outDir`; produces the semantic index, quick-read files and sidebar overview after decoding |
| `smart-pou-structure` | Internal structure of one POU: interface parameters (L-area address + type), box-level instruction chain, call sites and arguments |
| `smart-lad` | Ladder reconstruction: reads `.smart` native LAD cells and prints text ladders per block and native network number (series/parallel/multi-branch, NO/NC/edge, coils, comparisons and box arguments); unverified networks are marked instead of drawn |
| `smart-opcal` | Comparison-instruction syntax check: line-by-line against the STL exported from the same project |
| `smart-ladder-elements` | Native LAD read/write judgement for one address (or a batch): read / write / undecided positions in native-verified blocks (contacts / coils / box OUT; pointer inputs and unmatched library calls marked undecided), plus compile-record occurrences for unverified blocks |
| `smart-net-trace` | Network trace: elements, write coils, boxes and constants in offset order |
| `smart-box-pins` | Box pin table: pin name = actual argument for library call boxes (MBUS_CTRL, MBUS_MSG, TON, CTU, MOV_*, …) |
| `smart-pin-dump` | Byte-level location: all occurrences of an address, or the operand records inside an offset range |
| `smart-var-usage` | Variable audit: all references, other address forms over the same bytes, write-point judgement |
| `smart-free-space` | Address usage and free ranges: pick new addresses before extending a program |
| `smart-conflict` | Address conflicts: overlaps (real / suspected / registered only) and fragmented free space |
| `smart-diff-project` | SMART project diff: default semantic summary (instruction adds/removes per block, block adds/removes, symbol table added/removed/renamed, order and offset noise); `full=true` returns the original block list / call chain / I/O / symbol table report |
| `smart-trace` | Siemens S7-200 SMART output-point condition trace (v1, read-only, LAD structure): given a `.smart` or decoded dir plus an address/symbol, lists write points, native LAD network topology, recursively referenced symbols, HMI/external parameter symbols, TON/CTU/R_TRIG timing instructions and unresolved items; `format=json` supported; library blocks, indirect addressing and unverified blocks are not expanded |
| `smart-scan-check` | Siemens S7-200 SMART simplified read/write audit (v1, read-only): approximates order as main program → CALL → subroutines/interrupts; reports same-cycle multi-writes, read-before-write, edge/state/T-C writes in multiple places, external (screen/touch/HMI/communication) writes sharing program writes, write-only/read-only symbols; no Task Configuration multi-task model (no cross-task check); `format=json` supported |
| `codesys-diff-project` | CoDeSys project diff: by default a semantic summary (declarations aligned by name with added/removed/address/type/init/comment changes, logic statement adds/removes, order-only changes and noise counts); `full=true` still returns the original line-level report |
| `plc-trace` | CoDeSys ST v1 output-point condition trace (read-only): given a symbol or address, lists write points with IF/ELSIF/ELSE condition trees, recursively referenced symbols, HMI external parameters, DBON/TON/edge timing instances and unresolved items; `format=json` supported; library internals and indirect addressing are not expanded |
| `plc-scan-check` | CoDeSys ST v1 task-order and read/write audit (read-only): approximates execution order from task programs and calls; reports same-cycle multi-writes, read-before-write, cross-task sharing, edge/state variables written in multiple places, external vs program writes to the same address, write-only/read-only symbols, and lists HMI external parameters separately; `format=json` supported; not a substitute for compiling or opening in the IDE |
| `hmi-decode` | HMI unified entry: identifies `.hmismart` / `.fsprj` / `.nbp` / `.mcp` / `.emtp` / `.exob` / `.dpa` and processes it (`.hmismart` via database direct read) |
| `hmi-diff-project` | HMI project diff for two `.hmismart` files: start screen, screen records, screen names, companion files |
| `ebpro-decode` | Weintek EasyBuilder Pro: decode screens / text objects / alarm events / text library from the compiled `.exob` |
| `fstudio-edit` | Flexem FStudio HMI texts: `scan` reads element texts; `make` builds a bilingual table and a text-library import table; `retag` switches the target-language column of an exported TextLib table; `.fsprj` is read-only, outputs are new tables or files |
| `wincc-edit` | Siemens WinCC flexible/SMART project text export tables: `scan` classifies rows; `apply` writes translations into the target column (producing a re-importable `.xls`); `check` self-checks against the original; `tw` converts Simplified to Traditional (Taiwan). Works on Screens / Others / Messages export tables, not on the `.hmismart` project itself |
| `ebpro-edit` | Weintek EBpro text label library `.lbl`: `scan` lists the state; `apply` writes the target-language slot from a TSV map (fills only untranslated/Chinese-residue rows by default; `overwrite=true` to replace existing translations; `inplace=true` writes back in place and keeps a `.bak`); `check` verifies the structure against the original. Only `.lbl` is changed, never the `.emtp` project itself |
| `ladder-auto` | Auto ladder: renders text ladders from native `.smart` LAD cell positions and wires per block and native `net`; unverified networks are reported, not approximated |
| `ladder-dvp` | Delta `.dvp` → text ladder, optionally limited to a line range |
| `ladder-from-stl` | Statement list (STL) → text ladder plus a mechanical explanation per network |
| `ladder-render` | Render a network description (spec JSON) into the fixed text-ladder layout |
| `dvp-structure` | Delta `.dvp` program structure: how many sections, each section's leading instruction, counts of conditions / outputs / instruction boxes |
| `dvp-nets` | Every instruction of one section (or all sections), with its index |
| `dvp-device-usage` | Where a device (`M100` / `D200` / `T0`) appears: section and instruction index |
| `dvp-free-space` | Device usage and contiguous free ranges: where to put a new address |
| `dvp-diff` | What differs between two `.dvp` files: section count, instruction count, first differing instruction |
| `smart-edit` | Controlled S7-200 SMART `.smart` editor (new file only, starts no software): `comment` writes a section comment; `add-var-label` adds one variable label for an unnamed VW address; `edit-network` turns empty horizontal line cells of a given LAD network into series normally-closed contacts, or changes non-negative integer literal arguments of instruction boxes; `add-network` clones an existing network of the same POU to its end, or synthesizes a single-row rung of series contacts plus a SET/RESET coil from the project's own templates when given `rung`; the output is inflated, re-parsed and checked against untouched regions; an existing output file is refused unless `overwrite=true` is passed (the original input is never modified) |
| `codesys-edit-check` | Post-edit and static checks: `mode=container` (default) compares zip entry order, compression and attributes against a baseline and verifies `openable`; `mode=full` runs all post-edit checks (optional `orig`/`only`/`decoded`); `mode=static` runs equivalent compile static checks (struct members/calls/address uniqueness/array bounds/undeclared symbols, exit 1 on failure) |
| `plc-context` | Fetch local context by object/block/network/address/symbol/task: calls the bundled `*_context.py` scripts with resolved absolute script paths and Python interpreter; given a project file it reuses a fresh archive or decodes on demand (an already decoded directory is also accepted); returns an index map by default, truncates at `maxLines`, and checks index consistency with `action=check` |

| `codesys-libs` | Read-only library check: copy the project to a temp directory, have the editor open/close only that temporary copy headlessly, and list the editor's "cannot open library" messages; if opening fails or the script does not finish, the check reports "library check incomplete" instead of passing |
| `codesys-open-check` | Actual-open check: copy to a temp directory, have the editor open/close only that temporary copy headlessly, and answer "can the IDE load it"; a successful open registers `openable=true` keyed by the file content's SHA-256, and a failure revokes the marker for that content; a failed open reports the original error and its category, and an unfinished script reports the last stage and captured editor output (run after every edit) |
| `plc-hidden-open` | Actual-open check in a hidden window or headless: copy the project to a temp directory and open the copy on an isolated hidden Win32 desktop — Delta `.dvp`→WPLSoft, Siemens `.smart`→STEP 7-Micro/WIN SMART, Omron `.cxp`/`.cxt`→CX-Programmer; the window never enters your desktop, takes no focus, does not control your desktop (no desktop switch, no simulated input, no clipboard access), and the check refuses when the same software is already running; LeadSys `.project`→LeadSys Studio `--noUI` headless. On failure it returns the failure text, classification and the tail of editor output; given `orig` it re-runs the original to separate an environment block from a change-related failure. Returns whether it opened, the main window title, error dialogs and window screenshot paths; temporary copy only, original untouched |
| `hmi-hidden-open` | Actual-open check in a hidden window for HMI projects: copy the project or project folder to a temp directory and open the copy on an isolated hidden Win32 desktop — WinCC flexible SMART (`.hmismart`), FStudio (`.fsprj`), EasyBuilder Pro (`.emtp`), NB-Designer (`.nbp`), McgsPro/LSTP (`.mcp`/`.mcgs`), DIAScreen (`.dpa`); the window never enters your desktop, takes no focus, does not control your desktop (no desktop switch, no simulated input, no clipboard access), and the check refuses when the same software is already running. Returns whether it opened, the main window title, error dialogs and window screenshot paths; temporary copy only, original untouched; missing software or a UAC elevation requirement is reported as not passed |
| `dpa-edit` | Delta DIAScreen `.dpa` control-address editor (pure binary, starts no software): `list` reads screens / elements / existing address fields, `set` changes only the existing read/write address fields of the named elements and writes to a new file (output must differ from the original; an existing output file is refused unless `overwrite=true`), `check` verifies container, length, gzip and the changed range against the original |
| `hmi-autoresize` | Turns off per-control "auto-resize by text/font" settings in HMI projects: Delta `.dpa` sets each element's `AutoResizeByText` to 0; Siemens `.hmismart` sets screen items' `FitToLargest` to false (adds it explicitly for TextField/DateTimeField, whose default is on) and changes `AutoSizing=AdaptBorder` to `None`. `scan` counts read-only; `apply` backs up originals to `backupDir` first, edits in place and re-reads every file to verify. Weintek `.emtp` is encrypted and uneditable; FStudio/NB/MCGS have no such per-control setting and are reported as such |
| `dvp-edit` | Delta WPLSoft `.dvp` controlled editor (experimental, starts no software, writes a new file and keeps the original; an existing output file is refused unless `overwrite=true`): `list` locates the used-grid byte count / columns / line table / Device Comment read-only, `rows` lists each row's start column, column count and start step (1-based), `address` validates display addresses and converts to internal values (X/Y octal, rejecting 8/9; Y10↔8), `set-comment` rewrites GBK plain-text device comments only, `patch-records` swaps equal-length 5-byte records only at the exact expected hit count, `add-network` adds a network from an isomorphic row template (updates line-table steps and header used-grid byte count; optional cell swaps inside the new row and comment updates), `add-rung` builds 5-byte records from display addresses for bit contacts (LD/LDI/AND/ANI, M/X/Y/T) or edge contacts (LDP/ANDP/LDF/ANDF) plus an OUT/SET/RST coil (M/Y) (step weights: bit contact/OUT=1, edge=2, SET/RST=4; OR/ORB parallel branches, compare contacts, timers and boxes are rejected with a pointer to add-network) and inserts the row with its step count (supports `dryRun` and comment updates), `check` verifies structure, per-row step counts and change scope against a baseline; opening or compiling must be confirmed by a person in WPLSoft |
| `dvp-signal-map` | Delta DVP read-only signal map (v1): from a `.dvp` or decoded dir, extracts encoder compare windows (C counter compare → M bit), DBON station pick bits, common condition bits, HMI/setting candidates, free Y/M/D samples and candidate combinations (e.g. auto + encoder window + station bit → free Y); text output includes source segment/row; `format=json` supported; does not read the HMI project; compare direction and process semantics need human confirmation |

The main decode tool `plc-decode` accepts an optional `reuse` flag: omitted (default `false`) it always performs a full fresh decode; with `reuse=true` and no `outDir`, it reuses the existing archive when the recorded source path, size and modification time still match. Archive folder names stay unchanged by default and gain a stable suffix only when the name is overlong (over 60 characters) or an existing source record explicitly belongs to a different project path. Sidebar decoding and the main tool share the same archive naming rules and write source records, so outputs produced from the sidebar can also be reused directly by `reuse` and `plc-context`.

Analysis limits: CoDeSys uses `plc-trace` / `plc-scan-check` (ST, order derived statically from Task Configuration and calls); Siemens SMART uses `smart-trace` / `smart-scan-check` (LAD, no multi-task model; order approximated as main program → CALL → subroutines/interrupts), and `smart-diff-project` defaults to a semantic summary; library internals/blocks, pointers, indirect addressing and complex expressions are not expanded and are listed as unresolved. Delta DVP provides `dvp-signal-map` (v1; does not read the HMI project; semantic diff / trace / read-write audit come later); WPLSoft compile results and status-bar step counts are not read automatically (the open check only proves the project opens; `check` verifies step counts statically). Omron now emits `语义索引.json` (symbols, rung instruction sequence and mnemonic-inferred read/write points, `assumed` marked, no full graphic topology); its A/B/C analysis comes later.


**Software interaction default**: AI interacts with engineering software hidden and without affecting your work (isolated hidden desktop / headless), does not control your desktop (no desktop switch, no simulated input, no clipboard access), unless you explicitly ask for a visible window; the verification entries are `plc-hidden-open` (PLC) and `hmi-hidden-open` (HMI).

### Slash commands

| Command | Purpose |
|---|---|
| `/plc-decode <file> [outDir]` | Unified decode entry |
| `/plc-archive` | Show the effective archive root, the default target and how to change it |
| `/codesys-read <project>` | Decode a `.project` (ST sources + report) or a `.dvp` (report) |
| `/dvp-read <project>` | Delta DVP structure and instruction-table report |
| `/smart-read <.smart/.smartlib> [outDir]` | Decode a SMART project or library |
| `/codesys-check <project>` | Decode a `.project`, then run an equivalent static compile check |
| `/codesys-verify <edited project> [original]` | Static check: record containers, object pairs, task calls, persistent-variable triples, empty VAR segments, how new objects were written; with the original it also compares the variable set and checks whether new objects were written by the software itself (`.dvp` not supported) |
| `/dvp-edit-check <edited.dvp> <baseline.dvp>` | Delta `.dvp` post-edit static check: compare used-grid byte count, line-table invariants, Device Comment text and summarize the differences against the baseline; does not replace an actual WPLSoft open/compile |
| `/codesys-diff <old> <new>` | CoDeSys project diff |
| `/smart-diff <old> <new> [--full]` | SMART project diff: semantic summary by default, `--full` returns the original complete report |
| `/smart-free-space <.smart>` | Address usage and free ranges |
| `/smart-conflict <.smart>` | Address conflict audit |
| `/smart-ladder <.smart> [address]` | Native LAD read/write judgement |
| `/smart-lad <.smart> [block] [native net]` | Ladder reconstruction (native LAD text ladder) |
| `/smart-opcal <.smart> <exported.awl>` | Comparison-instruction syntax check |
| `/hmi-decode <.hmismart / .fsprj / .nbp / .mcp / .emtp / .exob / .dpa> [outDir]` | HMI project decode |
| `/hmi-diff <old .hmismart> <new .hmismart>` | HMI project diff |
| `/ladder on\|off\|status` | Ladder switch (off by default; takes effect immediately) |
| `/ladder-auto <.smart> [block] [native net] [out.txt]` | Render a native LAD text ladder from `.smart` |
| `/ladder-dvp <.dvp> [from] [to] [out.txt]` | Render a `.dvp` project |
| `/ladder-stl <stl.txt> [out.txt]` | Statement list → ladder + explanation |
| `/ladder-spec <spec.json> [out.txt]` | Render a spec JSON |
| `/plc-calibrate <format> <bytes or cmd:XX> <name> [note]` | Record an unresolved byte/opcode in the calibration table; later decodes use the name |

### Bundled skills (load by name)

| Skill | What it covers |
|---|---|
| `plc-decode-workflow` | Decoding ground rules: get the export first, pair every judgement with a check, two CoDeSys traps, a route for new formats; five format classes (including Omron CX-Programmer) with per-format criteria and semantic navigation entries |
| `smart-read-project-workflow` | Reading .smart / .smartlib: container → blocks → instructions → operands → symbol tables, format constants, pin attribution, read/write judgement, native LAD topology rules and limits |
| `delta-dvp-workflow` | Reading .dvp: decoding flow, instruction-encoding reference, semantic navigation and context queries, known limits |
| `codesys-edit-workflow` | Editing `.project`: container and record-container format, the two "rebuild byte-for-byte before editing" criteria, a working parse/build implementation, adding Action objects and comparing addresses, post-edit checks and known limits; headless is read-only diagnostics and saving in the IDE is done by a person in the visible UI |
| `dpa-edit-workflow` | Direct binary editing of Delta DIAScreen `.dpa` control addresses: container and body structure, editable field boundaries, length and gzip re-encoding, post-edit structure and change-scope checks |
| `delta-dvp-edit-workflow` | Editing Delta WPLSoft `.dvp` directly: grid columns and 5-byte cells, header used-grid byte count, line-table column/step entries, GBK device comments, controlled equal-length address swaps / comment edits / template-based new networks, post-edit static checks and the human open/compile boundary |
| `smart-edit-workflow` | Editing Siemens `.smart` directly: the four controlled actions (section comments, VW variable labels, targeted LAD network edits, cloning or template-based new networks), parameters, rejection conditions, post-write verification and limits |
| `hmi-decode-workflow` | Reading HMI formats (.hmismart database read, .dpa, …) |
| `ladder-workflow` | Ladder text layout rules and auto-rendering |
| `hidden-open-workflow` | Hidden-window actual-open verification entry points and limits: PLC and HMI open checks, no focus stealing, refusal when the same software is running, temporary copies only |
| `hmi-autoresize-workflow` | Turning off HMI control auto-resize by text: where the switches live and their defaults for `.dpa` / `.hmismart`, boundaries of touching only the target switch, WinCC property blobs and the database update flow, post-edit zero-remaining/decode/actual-open checks |

## Output

By default the plugin writes to `解码归档/<platform layer>/<project folder name>/` in the **workspace**: the archive root holds one directory per platform (台达DVP, 雷赛CoDeSys, 西门子SMART, 欧姆龙PLC, 其他) and the project sits inside it. The folder name is used rather than the file name, so same-named projects in different folders do not overwrite each other; when one folder holds several project files, `<folder>_<file>` is used. Pass `outDir` to override. HMI decoding also lands in `解码归档/<platform layer>/<project name>/HMI解码/` (platform layers: 西门子HMI, 台达HMI, 繁易HMI, 威纶通HMI, 欧姆龙HMI, 昆仑通态HMI), so FStudio no longer writes into the project folder; HMI diffs land in `解码归档/<platform layer>/<project name>/HMI差异_<timestamp>/`.

Intermediate files stay out of `解码归档`: the `.project` unpack directory is temporary and deleted after use; temporary copies and temporary JSON from tools go to `_中间文件/plc-decode/` in the workspace and are removed after use; actual-open screenshots go to `_中间文件/plc-hidden-open/` or `_中间文件/hmi-hidden-open/` (each keeps the latest 20 runs); Python bytecode is never written into the plugin directory.

| Format | Main files |
|---|---|
| `.project` | `00-索引.md` (read this first), `速读.md` (semantic navigation), `语义索引.json`, `地址索引.csv`, `pous/<object>.txt` (readable ST sources), `raw/` (raw-string evidence), `工程内容报告.md`, `全部字符串.txt`, `对象表.md`, `项目树.md`, `程序速览.md` |
| `.dvp` | `00-索引.md`, `速读.md` (semantic navigation), `语义索引.json`, `地址索引.csv`, `解码报告.md` (structure / section comments / device comments / instruction table), `程序速览.md`, optional `程序解读.md` |
| `.smart` / `.smartlib` | `00-目录.md` (read this first), `程序.lad` (native LAD text ladder, topology source), `速读.md` (address read/write navigation), `语义索引.json`, `地址索引.csv`, `解码报告.md`, `程序速览.md`, `元素记录.tsv` (index stream for native-verified blocks), `地址出现.tsv` (occurrence index across all blocks, occurrence only), `库调用实参.tsv` (connected arguments of multi-line library call boxes), `符号地址.tsv`, `分析.md`, `记录.json`, `字符串全录.txt` |
| `.cxp` / `.cxt` | `00-索引.md` (read this first), `速读.md` (one line per non-empty rung), `解码报告.md` (PLC config, program structure, full mnemonics per rung, statistics checks, reference checks), `变量表.tsv`, `指令表.tsv`, `助记符参考.tsv`, `语义索引.json` (symbols, rung instruction sequence and mnemonic-level read/write points), `记录.json`, `工程文本.cxt` (decompressed text, system password values masked) |
| `.hmismart` | `HMI解码报告.md`, `00-格式说明.md`, `10-画面.tsv`, `11-元件.tsv`, `12-文本.tsv`, `13-变量.tsv`, `14-对象类型.tsv`, `15-屏上文本.tsv`, `16-地址对照.tsv`, `17-元件变量.tsv` (object-property tag bindings), `18-事件脚本引用.tsv`, `19-报警引用.tsv`, `20-调度引用.tsv`; binary-scan output when no LocalDB |
| `.fsprj` | `画面.tsv`, `控件.tsv`, `控件地址.tsv`, `变量.tsv` |
| `.nbp` / `.mcp` | `解码报告.md` plus screen/control (or tag/alarm/strategy) JSON |
| `.emtp` / `.exob` | `HMI解码/HMI解码报告.md` + `00-格式说明.md`, `10-画面.tsv`, `11-文字对象.tsv`, `12-报警事件.tsv`, `13-文字库.tsv`, `08-统计.json` |
| `.dpa` | `HMI解码报告.md`, `08-统计.json`, `10-画面.tsv`, `11-元件.tsv`, `12-状态.tsv`, `13-地址表.tsv`, `14-文字.tsv`, `15-变量映射.tsv`, `16-地址引用明细.tsv`, `17-内嵌库.tsv`, `18-二进制清单.tsv`, `19-口令与权限.tsv`, `20-图片/`, `21-控件地址体检.tsv` (address format and required-address audit; system functions and valid internal HMI addresses listed separately), `30-宏/`, `90-全量记录.jsonl` |

### Querying the semantic navigation

CoDeSys, Delta DVP and Siemens SMART projects carry `速读.md`, `语义索引.json` and `地址索引.csv` (start with `速读.md` for CoDeSys and Delta; for Siemens SMART, read `程序.lad` for topology and `速读.md` for address read/write lookup); Omron `.cxp`/`.cxt` produces `速读.md`, `指令表.tsv`, `助记符参考.tsv` and `语义索引.json` (symbols, rung instruction sequence and mnemonic-level read/write points; reading order in Supported files). To inspect the context of an object, symbol, address or network, query the index and sources with the bundled scripts instead of reading whole reports:

```sh
python assets/codesys-tools/codesys_context.py <decoded dir> --object <name>   # or --symbol / --address / --task / --list
python assets/codesys-tools/dvp_context.py <decoded dir> --network N           # or --address D670 / --list / --check
python assets/codesys-tools/smart_context.py <decoded dir> --address <addr>    # or --network <block> --net N / --symbol / --list / --check
```

- CoDeSys: `pous/` holds readable sources only (`METHOD` and `ACTION` are restored from their own containers); raw strings that cannot be reliably restored are moved to `raw/` as evidence only. `语义索引.json` records object kinds, ownership, calls, callers, declared symbols and read/write points; `地址索引.csv` is derived from the same index.
- Delta DVP: one line per network in `速读.md` gives section name, main actions and written/read addresses; every instruction lives in `语义索引.json`. `?name`, `?CMP(relation)` and unrecognised records remain inferred or undecided.
- Siemens SMART: `程序.lad` is the native LAD text ladder (source for topology, series/parallel structure and contact polarity); `速读.md`, `语义索引.json`, `地址索引.csv` and `元素记录.tsv` cover only native-verified blocks for address read/write lookup (never parallel topology), using native block and network numbers. `地址出现.tsv` lists where an address occurs across all blocks (including unverified library blocks) without judging read/write, and `库调用实参.tsv` lists connected arguments of multi-line library call boxes by native pin labels. Use `smart-ladder-elements` for read/write judgement on native-verified blocks (normal inputs read, outputs written; pointer inputs such as DataPtr and unmatched calls marked undecided; unverified blocks outside the verdict with compile-record occurrences listed separately). Unverified library blocks or multi-line library-call networks are listed in `00-目录.md`. `记录.json` remains the raw record index for analysis tools.
- Omron CX-Programmer: read `速读.md` → `解码报告.md` → `指令表.tsv` / `助记符参考.tsv` / `变量表.tsv` / `语义索引.json` / `记录.json`; `语义索引.json` records symbols (address/type/comment/scope), rung instruction sequences and mnemonic-inferred read/write points (non-LD/AND/OR ops take the last operand as write and mark `assumed=true`); it does not restore full graphic topology; the mnemonic reference only checks vocabulary membership, not numeric function codes or operand semantics.
- Re-decode after the project changes: old indexes expire, and re-decoding clears stale files in `pous/` and `raw/`.

## Sidebar overview

The right sidebar gets a "PLC program" pane: it scans the session workspace's `解码归档` (or the archive root configured by `archiveDir`) for decoded projects, lists blocks and networks, and shows the network you pick. It only reads decoded output and never touches project files.

- The pane lists every project on its own; when a project has several decode runs it takes the newest one and shows which run and when it was decoded.
- Blocks are listed with networks inside, in the same monospace layout as the program text; addresses carry their `〔symbol〕` names.
- A project file found in the workspace can be decoded right from the pane; the blocks show up as soon as it finishes.
- With nothing decoded yet, the pane says so instead of showing an empty list.

### Ladder rendering (off by default)

Ladder tools are disabled by default so a plain decode does not add another set of tools:

- Turn on: `/ladder on` (immediate, no restart); off: `/ladder off`; status: `/ladder status`
- Or set `config: { ladder: true }` on this plugin's row in the profile `cordis.patch.yml` as the initial state
- While disabled, the ladder tools answer with a one-line hint; decoding is unaffected
- The first three decodes append a hint that ladder diagrams are available (1/3, 2/3, 3/3), then it stops; switch state and the counter live in `$DSH_HOME/ladder-state.json`

### Changing the archive root (no code change)

Add `archiveDir` (the common one) to this plugin's row in the profile `cordis.patch.yml` (`$DSH_HOME/profiles/<profile>/cordis.patch.yml`):

`archiveDir` is the archive **root**: a relative path resolves against the current session workspace, an absolute path is used as is; the default is `解码归档`. Restart DSH after changing it; `/plc-archive` shows the effective value, and `outDir` overrides it for a single run. The same setting applies to HMI decoding and the sidebar scan.

Three optional keys: `python` (Python interpreter path; when unset the plugin probes `PLCDECODE_PYTHON` / `DSH_PYTHON`, the DSH bundled runtime, `py -3`, then `python` on `PATH`); `leadsysExe` (LeadSys Studio executable path; when unset the plugin checks `LEADSYS_STUDIO_EXE`, the uninstall registry `InstallLocation`, App Paths, the `.project` file association, then the default Program Files location); `leadsysProfile` (profile name; when unset `LEADSYS_PROFILE`, then the first `.profile` under the install directory's Profiles).

The smart `记录.json` is the input of the analysis tools (address usage, variable usage, …) and also the marker that identifies a decoded directory. The report header carries a **source fingerprint** (file size + mtime); re-check it after the project changes.

## Editing projects

**All three decoded programs can now be partially edited**: CoDeSys `.project`, Delta `.dvp` and Siemens `.smart`. Common rules:

- Edits use file-level reads and writes only; no engineering software is started, closed or driven. The output must be a new file, never the original path.
- Read the current project to confirm the target first. A passing static check or a successful decode only proves the structure is self-consistent — **it does not prove the software opens it, compiles it or behaves correctly**; a person confirms those in the visible UI.
- Keep your own backup first, run the checks and decode the result again; everything outside the intended change stays byte-identical (or object-identical).

| Decoded program | What can be partially edited now | Entry point | Verification |
|---|---|---|---|
| CoDeSys / LeadSysStudio `.project` | Text lines, declarations, records, task call entries, persistent variables; a new Action object; batch address comparison and sorting | skill `codesys-edit-workflow` + reference implementations in `assets/codesys-tools/` | `/codesys-verify` static check, `codesys-edit-check` container check, `codesys-libs`, `codesys-open-check` actual-open check with an openable marker |
| Delta WPLSoft `.dvp` | Device comments (variable names, notes); equal-length address swaps in 5-byte program cells (same-kind registers, bits, constants); one network added from an isomorphic row template | tool `dvp-edit` + skill `delta-dvp-edit-workflow` | `check` / `/dvp-edit-check` static review; software open verification via `plc-hidden-open` (hidden window), compilation confirmed by a person |
| Siemens S7-200 SMART `.smart` | Section comments; one VW variable label; series normally-closed contacts and integer constant arguments in a LAD network; a new network cloned or synthesized as a single-row rung from native templates | tool `smart-edit` + skill `smart-edit-workflow` | automatic inflate, re-parse and untouched-region check after writing; software open verification via `plc-hidden-open` (hidden window), compilation confirmed by a person |

### Siemens `.smart`

Tool `smart-edit` (implementation under `assets/siemens-smart/`, pure file operations, no third-party dependencies):

- `comment`: writes a GBK comment into the given empty section-comment slot (`slot` is the offset in the inflated body; the record header and empty length before the slot are verified, a non-empty slot is rejected; `text` is GBK-encoded and round-trip checked, or pass `gbkHex`).
- `add-var-label`: adds one variable label (`address`, `label`) for an unnamed `VW` address; one per call, labels are limited to GBK 4 or 8 bytes; an already named address or a duplicate label is rejected. When the project has native named-VW records their attribute tail is used for cross-checking; otherwise the proven VW attribute tail is written into the first empty symbol-table placeholder.
- `edit-network`: inside the given POU and LAD network, `insertNcContacts` turns an empty horizontal line cell at `row`/`col` (0-based) into a series normally-closed contact (symbol name or direct bit address, in the project's own encoding form; mixed forms or a missing native template are rejected); `setLiterals` changes an existing non-negative integer literal argument of an instruction box (keeping its signedness, radix and width; widening from observed native widths when out of range, rejecting when not representable). The edited network is written back as uncompiled LAD; other networks stay untouched.
- `add-network`: appends an uncompiled network to the end of a POU. `fromNetwork` clones an existing network of the same POU; `rung` takes `{contacts:[{kind:"NO"|"NC",operand}...],coil:{kind:"SET"|"RESET",operand}}` and synthesizes a single-row series rung (1..8 contacts followed by one set or reset coil) from the input project's native contact and coil templates.
- Scope and limits: only the observed `SH3` header, zlib body and R02.04 LAD format (POU version 8, block_version `0x000d`, network_version 1; V02.04 and V02.08 save forms observed); new file only; no editing existing symbols, no batch additions, no deleting contacts or instruction boxes, no hand-drawn multi-row parallel networks, no compiled STL generation. Success is reported only after the result is inflated again, the target content is re-parsed and untouched regions are compared byte for byte.

### `.project`

CoDeSys V3.5 `.project` only: strip blank lines, change text, remove declarations, adjust task call entries, remove persistent variables in all three places. The package ships the format, the criteria and working implementations, not fixed buttons — what to change is up to the task at hand, and whether it may be changed is decided by two criteria: an object may only be touched after it can be rebuilt byte-for-byte from the parse; the result must decode back correctly. You perform the write, with your own backup first.

- Spec: the bundled skill `codesys-edit-workflow` (load by name) — container and record-container format, last record has no terminator, inserting text touches only the string table and the target section, deleting objects keeps `.object`/`.meta` pairs and the task call count in sync, persistent variables live in three places.
- Reference implementation: `assets/codesys-tools/quick_edit.py` — import it and write your own edit (`read_varint` / `split_file` / `load_strings` / `parse_container` / `build_container`); `--check` only rebuilds and compares (writes nothing), `--strip-blank` is one example of an edit.
- Text-record binary library: `assets/codesys-tools/st_edit.py` — `ProjectTextEditor(path)` reads `.object` text records by section (`object_sections`), replaces a whole section's lines with `set_section_lines`, and `save(out_path)` writes a new file after checking the old string table can be rebuilt byte-for-byte; it starts no IDE and leaves other objects, meta, configuration and cache entries untouched.
- Adding an Action object: `assets/codesys-tools/add_action.py` — appends a real Action to an existing `PROGRAM` (an independent record container with its own GUID and a `.meta` pointing back to the parent); clones an existing action's `.meta`/`.object` structure and adds the string-table and zip entries. It creates the action object only; call statements in the parent program are written separately as needed, then decode again to confirm ownership and body.
- Clearing persistent variables: `assets/codesys-tools/persistent_clean.py` — removes persistent variables in sync across all three places by `namespace.variable` (declaration in `VAR_GLOBAL PERSISTENT*`, the `PersistentVars` generated-comment + instance-path pair, and turning the path field in `persistentvarlists.auxiliary` into a `Dummy__` deletion tombstone); does not renumber other variables' indices, offsets or addresses, writes a new file only and keeps the original, and `check_edit.py`'s `persistent` check does not treat `Dummy__` tombstones as live variables.
- Address parsing, comparison and sorting: `assets/codesys-tools/addr_compare.py`, pure standard library, importable and runnable as a CLI; IEC addresses are grouped by area (I→Q→M) and ordered within an area by real start position, coarser types first on a tie (LWORD→DWORD→WORD→BYTE→bit); `%MX` uses a byte number while `%MW` uses a word number (start byte = word number × 2), so equal suffix numbers do not mean the same position; Delta addresses are grouped by device type (X→Y→M→S→T→C→D) and ordered by number and bit within a type; different areas or types are only grouped, never compared as physical overlap. The CoDeSys decoded address index uses the same core.
- Headless is read-only diagnostics: the `--noUI` script interface is only for reading diagnostics. The plugin ships no headless write tool — new objects that only the software can generate, or changes that the software itself must save, are created/saved by a person in the visible LeadSys UI; everything else is written directly in the binary format, decoded again to verify, and finally checked with `codesys-open-check`.
- Post-edit check: `/codesys-verify <edited project> [original]` (checks `structure` / `objpair` / `storefmt` / `taskcalls` / `orphans` / `persistent` / `persistent-format` / `openable` / `emptyseg` / `addrspan` / `identref` / `varset` / `indent` / `fastcmp` / `zip-format`; `--list`, `--only` / `--skip`, `--extra` to extend); `persistent-format` checks the `PersistentVars` registration source for its block header, `END_VAR`, entries and generated comments; `taskcalls` checks the call list's `0x29` separators, `0x11` item tails, `0x00` terminator and item count; `openable` passes only with a marker registered after the editor really opened the current file content. With `--baseline`, the same checks also run against the baseline and are diffed: the report lists new failures and baseline-existing findings with counts; when there are no new failures and `openable` passed, the exit code is 0 (`openable` failures are listed separately and still fail). `check_edit.py <project> --decoded <decoded dir> --only semantic` additionally checks the semantic index, `pous/` line numbers, calls and read/write points, `地址索引.csv` and the navigation wording. `codesys-edit-check` defaults to `mode=container` (zip format and `openable` against the pre-edit baseline); `mode=full` runs all checks above (optional `orig` for fingerprint and variable-set comparison), and `mode=static` runs equivalent compile static checks (`check_project.py` exits 1 on any failure). Original fingerprints live in the workspace `_中间文件/orig-fp` directory, never next to the original.
- Sampled-value rule: encoder positions, counter values, speeds and similar quantities that may change several steps within one cycle are captured with ranges, hysteresis, latching, change detection or hardware capture, not by equality to one specific value. `fastcmp` scans ST for single-equality comparisons involving such values and reports them; a passing static check does not prove the dynamic semantics, so the sampling path still needs a human review. Rules live in the bundled skill `codesys-edit-workflow`.
- Libraries and open check: `codesys-libs` copies the project to a temporary directory, has the editor open/close only that temporary copy headlessly, and reports the editor's "cannot open library" text; if opening fails or the script does not finish, it reports "library check incomplete" and does not pass; `codesys-open-check` has the editor open that temporary copy read-only, answers whether it loads, and registers the actual-open marker `openable=true` (bound to the file content's SHA-256; a failed open revokes the marker for that content); when opening fails it reports the original error, its category, the tail of editor output and a classification code; given `orig` (original/baseline) it re-runs the original: if the original opens, the failure is marked change-related; if the original fails the same way (for example missing libraries), it is marked an environment block — hand-built objects and cross-project copies are caught only here. The project at its original path is never handed to the headless process; the headless script only opens and closes, never saves.
- Editor location: these tools use a local LeadSys Studio; the path and profile come from tool arguments, plugin config `leadsysExe` / `leadsysProfile`, environment variables `LEADSYS_STUDIO_EXE` / `LEADSYS_PROFILE`, and otherwise from the uninstall registry `InstallLocation` (`CODESYS\Common\LeadSys Studio.exe`), App Paths, the `.project` file association and the default Program Files location. When it cannot be found the tool lists the paths checked instead of guessing.
- Only the editor can tell whether it opens: a decoder that accepts the file is not proof the IDE loads it; run `codesys-open-check` for the headless actual-open check. After the IDE saves the project, decode it again before trusting any earlier result.

### `.dpa` control addresses

The modification side for Delta DIAScreen `.dpa` does one thing: rewrite **existing** variable-address fields of Element records (`ReadVar`, `WriteVar` and numbered members of that family). It edits the binary directly, starts no DIAScreen and calls no headless software interface.

- Tool `dpa-edit`: `list` reads screen numbers/names, element numbers and existing address fields first; `set` writes the new values in `changes` (each item has `screen`, `element`, `fields`) to the new file named by `output`, which must differ from the original so the original project stays untouched; `check --orig` verifies container, records, embedded blocks and the set of changed fields against the original.
- Boundaries: only address field values change; the original connection prefix and every other byte are preserved. When a value changes length, the header body length, XOR body, gzip and CRC are updated in sync. No adding/deleting controls and no editing macros, pictures, embedded databases or other fields; adding controls, editing macros or deleting elements is done by a person in the visible DIAScreen UI.
- Rules live in the bundled skill `dpa-edit-workflow` (load by name); the internal script is `assets/diascreen-tools/dpa_tools.py`. Besides the tool's own mandatory checks, decode the result again to verify screens, elements and addresses; whether DIAScreen opens it is confirmed by a person.

### `.dvp` device comments, equal-length records and template-based new networks

The modification side for Delta WPLSoft `.dvp` offers three controlled actions: rewrite the GBK plain-text device comments in `Device Comment`; swap 5-byte records inside the program grid with equal length at an exact expected hit count; add one network from an isomorphic row template of the same project. It writes a new file only, starts no WPLSoft and leaves the original untouched.

- Tool `dvp-edit`: `list` locates the header used-grid byte count, columns, line table and `Device Comment` read-only; `rows` lists every row's start column, column count and start step (1-based); `set-comment` rebuilds only the comment text from `updates` (`{address: comment}`), adding new entries, rewriting existing ones or deleting with an empty string, with single-line text encodable in GBK; `patch-records` takes `changes` (each item has `from` and `to` as 10-digit hex for 5-byte records, plus `expect` as the exact hit count) and matches whole cells only inside the program grid, writing nothing if any hit count differs; `add-network` clones the non-END row named by `templateRow` after `insertAfterRow` (default: before the END row), takes the new row's step count from the template row (difference of adjacent line-table start steps), shifts following rows' steps and columns, and updates the header used-grid byte count; `replacements` swaps cells inside the new row only and `updates` writes comments in the same run; `check --baseline` summarizes structure invariants, comment differences, changed ranges and changed 5-byte cells against the baseline. `set-comment`, `patch-records` and `add-network` require `output`, which must differ from the original.
- Boundaries: a comment-only edit leaves the program area, header and tail bytes untouched; an equal-length cell swap changes neither column count, row length nor line table; `add-network` clones whole rows to the insertion point and does not insert/delete columns inside an existing row, move/delete rows or change other header fields; saved variants whose line-table encoding is not recognised get no row-level edits. Cell positions carry series/parallel meaning, so cells are never reordered or empty slots compressed; closing encodings of comparison and branch cells are not swapped based on a read-side rendering. A passing static check only means the structure is self-consistent; opening is verified via `plc-hidden-open` (hidden window), and compiling and running are confirmed by a person.
- Rules live in the bundled skill `delta-dvp-edit-workflow` (load by name); the internal script is `assets/dvp-tools/dvp_edit.py`.

### HMI text tables and label libraries

- **Flexem FStudio**: tool `fstudio-edit` (`scan` / `make` / `retag`). `scan` reads element texts; `make` builds a bilingual table and a text-library import table; `retag` changes only the target-language column of an exported TextLib table and leaves other columns untouched, producing a re-importable xlsx. `.fsprj` is read-only and the project itself is never modified; after importing into the FStudio text library, tick "use text library" on each element to point at the entry.
- **Siemens WinCC**: tool `wincc-edit` (`scan` / `apply` / `check` / `tw`). `apply` writes translations into the target column and produces a re-importable `.xls`; `check` verifies row count, key column, ignored rows, Chinese residue and one translation per source; `tw` converts Simplified to Traditional (Taiwan). It edits the Screens / Others / Messages export tables, not the `.hmismart` project; save the project in WinCC after re-importing.
- **Weintek EBpro**: tool `ebpro-edit` (`scan` / `apply` / `check`). `apply` writes the target-language slot from a TSV map (only untranslated/Chinese-residue rows by default; `overwrite=true` to replace existing translations; `inplace=true` writes back in place and keeps a `.bak`); `check` verifies equal entry count, names, state counts, slot counts and end marker, untouched source slots, and no empty or Chinese-residue target slots. Only the exported `.lbl` text label library is changed, never the `.emtp` project itself; opening it in the vendor software is confirmed by a person.
- Scripts live in `assets/hmi-i18n/` (`fstudio_i18n.py`, `wincc_i18n.py`, `ebpro_lbl_i18n.py`, `tw_phrases.tsv`). The tools only read and write tables and label libraries, start no engineering software; whether the vendor software imports and applies the result is confirmed by a person.

### HMI control auto-resize

Tool `hmi-autoresize` turns off per-control "auto-resize by text/font" settings: `.dpa` sets each element's `AutoResizeByText` to 0; `.hmismart` sets screen items' `FitToLargest` to false (adds it explicitly for TextField/DateTimeField, whose default is on) and changes `AutoSizing=AdaptBorder` to `None`. `scan` counts read-only; `apply` requires `backupDir` to back up originals, edits in place and then re-reads every file to verify. `.emtp` is encrypted and cannot be edited; FStudio/NB/MCGS have no such per-control setting and are reported as such.

- Rules live in the bundled skill `hmi-autoresize-workflow` (load by name); the script is `assets/hmi-autoresize/wincc-autoresize.ps1`, and the WinCC property-blob database helper is `assets/hmi-autoresize/bin/wincc-autoresize.exe` (source in `src/`).
- Boundaries: only the target switch is changed — geometry, texts, addresses, scripts and controls are untouched; `.hmismart` editing needs WinCC flexible SMART and SQL Server LocalDB on the machine; a version-conversion prompt left unanswered in hidden verification is reported as "not completed", not as a broken file; actual opening is verified via `hmi-hidden-open`.

## Known limits

- Editing `.project`: direct binary editing covers CoDeSys V3.5 family projects (including LeadSysStudio-saved ones) only; Delta `.dvp` has its own editing side and Siemens `.smart` is edited through `smart-edit`. Changing `A` values, `cfg` entries other than the record count, and `type` is unverified; never delete string-table entries (indices shift and every object breaks); leave the user/password hashes in the project root object alone. `add_action.py` only adds the action object and does not edit the parent program body; write the call statements separately.
- Editing `.smart`: only the observed `SH3` header, zlib body and R02.04 LAD networks (V02.04 / V02.08 save forms) are covered; only the four actions `comment`, `add-var-label`, `edit-network`, `add-network` are open; existing symbols cannot be edited, labels cannot be batch-added or made longer or of other data types, contacts or instruction boxes cannot be deleted, multi-row parallel networks cannot be hand-drawn, and no compiled STL is generated. A custom `rung` synthesizes only a single-row series chain of NO/NC contacts followed by one SET or RESET coil; multi-row parallel logic, timers/counters/function boxes and ordinary output coils are out of scope. Symbol-text and address-reference forms are written in the project's own encoding and never mixed; actual opening or compilation is confirmed by a person.
- Editing `.dvp`: only the recognised program-grid and `Device Comment` structure is covered; the controlled actions are device comments, equal-length cell swaps and adding a network from an isomorphic row template (whole-row cloning, never editing inside an existing row). Saved variants whose line-table encoding is not recognised get no row-level edits. A passing static check does not replace opening, compiling or running the file in WPLSoft.
- Editing `.dpa`: only existing control read/write address fields can change; no adding/deleting controls, editing macros or embedded blocks. The control-address audit flags missing or malformed read/write addresses from field format and widget-role duties; system action names of login/password widgets (such as `Login` or `SetUserPassword`) are listed separately as system functions and are not address errors; valid internal HMI addresses within the manual's ranges (`- Editing `.dpa`: only existing control read/write address fields can change; no adding/deleting controls, editing macros or embedded blocks. The control-address audit flags missing or malformed read/write addresses from field format and widget-role duties; system action names of login/password widgets (such as `Login` or `SetUserPassword`)  family, `$M`/`$EML` retentive family, indirect addressing and `EM` extended memory) are listed separately and not counted as errors. The audit is a static hint, and the final word is DIAScreen compiling/opening the file. A passing decode only proves the container, records and address tables are readable; it does not mean DIAScreen can compile or download the project — on a storage-related compile error, compare against a known-good backup on the same machine first instead of declaring the file corrupt.
- Editing HMI texts: covers FStudio element texts and text-library tables, WinCC project text export tables (Screens / Others / Messages), and EBpro `.lbl` text label libraries; the project itself is not modified directly. Reading or writing `.xls` tables needs local Excel or LibreOffice Kit (environment variables `WINCC_LO_KIT` / `WINCC_LO_NODE`), and `.xls` handling in `fstudio-edit` additionally needs `xlrd` / `xlwt`.
- Turning off auto-resize: only Delta `.dpa` and Siemens `.hmismart` are covered; `.emtp` is encrypted and cannot be edited, and FStudio/NB/MCGS have no such per-control setting. `apply` edits the project in place and requires `backupDir`; whether the vendor software opens the result is still confirmed by a person (or checked via `hmi-hidden-open`).
- Omron `.cxp`/`.cxt`: decompression, native text parsing and archiving only; no ladder graphics or series/parallel drawing, no instruction semantics inference; the mnemonic reference only checks vocabulary membership and holds no numeric function-code mapping, operand rules or semantics.

- HMI projects: `.hmismart` is a SQL Server database file; the screen / object / text attribution chain comes from joining its tables. Without a local LocalDB, decoding falls back to a binary scan that yields only object names and unattributed texts. Sibling `{{GUID}}.data` (ES2RT stream) still adds tag names, control names and binding candidates. Without tags, a FStudio project keeps control addresses only in the action table of `Bin\fshmi.bin`. MCGS decoding needs a sample to verify against.
- Weintek EasyBuilder Pro: the `.emtp` body is compressed and encrypted, so only the compiled `.exob` of the same project can be read; the tables reflect the project **at compile time** (recompile first if the project changed). The compiled output carries only the source language, no translations. Screen membership is inferred from object-stream segments; x/y/w/h in the tables are text-box metrics, not screen coordinates.
- Delta DIAScreen: element `Type` / `SubType` are widget type codes with no published table, so the tools judge usage from addresses and texts instead of naming them. Pictures are element bitmaps, not screen captures (assembling the full screen from element coordinates is out of scope).
- Pin-level arguments of library call boxes (e.g. Slave / RW / Addr / Count / DataPtr of MBUS_MSG) cannot be decoded; the tools say so instead of guessing.
- Encrypted or specially compressed projects may fail to decode; the decoder reports an error rather than a half-true result.
- Ladder series/parallel topology is reconstructed from instruction records; comparison instructions are derived from syntax and can be checked line by line against an exported STL with `smart-opcal`. Pin-level actual arguments in library call regions without standard box headers are not covered.
- Inferred instruction names are marked with `?` and listed with their basis at the end of the report; undecoded names keep the raw form `??xx`. Unrecognised records are listed in the report ledger and never treated as confirmed instructions.
- `.project` `raw/` holds raw-string evidence (`raw-evidence`) only and is not trusted ST source; `METHOD` and `ACTION` are child objects of their program or function block, and ownership comes from the parent reference.

## Development

```sh
npm run check                 # syntax check
npm run smoke                 # load the plugin and verify registrations (37 tools / 23 commands)
npm run smoke -- <project>    # additionally decode one real project end-to-end
npm run build:client          # rebundle the sidebar UI after editing view/entry.jsx
npm run check:client          # verify view/client.js matches its source
npm pack --dry-run            # inspect package contents (node_modules and publish/ must not be inside)
```

## Structure

```
index.js                     plugin entry: tool and command registration, multi-format dispatch, SMART and Omron decoders, quick-read and semantic-index wiring
hmi.js                       HMI decoding module (tools/commands/skill registration, called by index.js)
ladder.js                    ladder rendering module (off by default, /ladder on; called by index.js)
assets/decode-pack.mjs       decoded-output writer (indexes, tables, records; SMART writes native text ladder to 程序.lad, derived index stream to 元素记录.tsv, plus 地址出现.tsv and 库调用实参.tsv)
assets/smart-native-lad.mjs  native LAD cell topology and text-ladder renderer (shared by smart-lad, ladder-auto and decode pack)
assets/smart-lad.mjs         legacy flat-sequence parser (compatibility reference only, not a topology source)
assets/smart-opcal.mjs       comparison-instruction syntax check script (used by smart-opcal)
assets/smart-read-project-workflow.md  .smart/.smartlib reading methodology (skill body)
assets/plc-decode-workflow.md decoding ground rules (skill body)
assets/hidden-open-workflow.md  hidden-window actual-open verification spec (skill body)
assets/delta-dvp-workflow.md Delta DVP reading and programming aid (skill body)
assets/siemens-smart-edit.mjs  `smart-edit` tool registration (argument checks, action dispatch, result notes)
assets/siemens-smart/        `.smart` editing implementation: smart-comment-patch.mjs, smart-var-label-add.mjs, smart-network-edit.mjs, smart-network-add.mjs, smart-lad-codec.mjs (native LAD cell codec)
assets/smart-edit-workflow.md  `.smart` editing spec (skill body)
assets/smart-net-trace.mjs   network trace script (used by smart-net-trace)
assets/codesys-tools/        CoDeSys / DVP decoding Python scripts (standard library only)
assets/codesys-tools/check_project.py  static semantic check after decoding (used by `/codesys-check`)
assets/codesys-tools/read_project.py    `.project` decode entry (exports readable sources and raw evidence, builds the semantic index)
assets/codesys-tools/codesys_semantic.py  CoDeSys semantic index and address-index builder
assets/codesys-tools/codesys_context.py   CoDeSys semantic context query (object / symbol / address / task)
assets/codesys-tools/dvp_context.py       Delta DVP semantic context query and consistency check
assets/codesys-tools/smart_context.py     Siemens SMART semantic context query and consistency check
assets/codesys-tools/check_edit.py     post-edit check (records / object pairs / task calls / persistent vars / address overlaps / sampled-value equality / semantic index with `--decoded`)
assets/codesys-tools/quick_edit.py     reference implementation for `.project` edits (parse / rebuild / strip-blank example)
assets/codesys-tools/st_edit.py        binary text-record editing library for `.project` (replace section lines, check string table rebuild)
assets/codesys-tools/add_action.py     add an Action object to an existing PROGRAM (clone structure, write a new file)
assets/codesys-tools/persistent_clean.py  clear persistent variables across all three places (declarations and instance paths removed, registry tombstoned with Dummy__)
assets/codesys-tools/addr_compare.py   batch PLC address parsing, comparison and sorting (importable and CLI)
assets/codesys-tools/test_check_edit.py  regression tests for address widths, MX/MW numbering, persistence tombstones and sampled-value checks
assets/codesys-tools/test_persistent_clean.py  regression tests for persistent_clean registry tombstones and removal boundaries
assets/codesys-edit-workflow.md  editing spec (skill body)
assets/dpa-edit-workflow.md  direct `.dpa` control-address editing rules (skill body)
assets/diascreen-tools/dpa_tools.py  `.dpa` control-address list/set/check implementation (used by dpa-edit)
assets/delta-dvp-edit-workflow.md  direct Delta `.dvp` editing rules (skill body)
assets/dvp-tools/dvp_edit.py  Delta `.dvp` comment / equal-length swap / static check implementation (used by dvp-edit and `/dvp-edit-check`)
assets/open-check/hidden_open.py  hidden-window actual-open verification script (used by plc-hidden-open)
assets/open-check/hmi_hidden_open.py  hidden-window actual-open verification script for HMI projects (used by hmi-hidden-open)
assets/hmismart-db.mjs      .hmismart database direct read (attach LocalDB, screens/objects/texts/tags/bindings/scripts/alarms/jobs)
assets/hmismart-db.ps1      PowerShell half of the above (copy + attach + dump TSVs)
assets/hmismart-decode.mjs  .hmismart binary-scan fallback (structure tables + .data names/bindings)
assets/hmismart-report.mjs  .hmismart human-readable report (screens/tags/connections)
assets/hmismart-screen-xlsx.py  screen｜text Excel (reads 12-文本.tsv)
assets/hmi-auto-decode.mjs  HMI batch entry: detect type → call the decoder → screen-text xlsx
assets/hmismart-diff.mjs    .hmismart project diff
assets/fstudio-tables.py    FStudio screen / control / control-address tables
assets/hmi-decode-workflow.md  HMI reading workflow (skill text)
assets/nb-decode.mjs         Omron NB-Designer decoder
assets/mcgs-decode.mjs       MCGS / LSTP decoder
assets/ebpro-decode.mjs      Weintek EasyBuilder Pro decoder (from .exob)
assets/dpa-decode.mjs        Delta DIAScreen decoder (from .dpa; includes the control read/write address audit)
assets/ladder-render.mjs     text-ladder renderer (used by ladder-render)
assets/stl-to-ladder.mjs     STL → ladder (used by ladder-from-stl)
assets/smart-ladder-auto.mjs .smart auto renderer (calls smart-native-lad.mjs, used by ladder-auto)
assets/pack-ladder.mjs       pack every block of a .smart project into one text-ladder file (batch rendering)
assets/dvp-ladder.mjs        .dvp auto renderer (used by ladder-dvp)
assets/platform.mjs          project extension → archive platform layer
assets/dvp-quickread.mjs     semantic navigation builder for all three PLC formats (quick-read, semantic index and address index)
assets/omron/                Omron CX-Programmer decoding: cxp-codec.mjs (DCL decompression), cxt-parser.mjs (native text parser), omron-decode.mjs (detection, archive and reports), instruction-ref.mjs (mnemonic reference lookup; ref/ holds the offline word lists)
assets/hmi-i18n-edit.mjs    fstudio-edit / wincc-edit / ebpro-edit tool registration (argument checks, action dispatch, result notes)
assets/hmi-i18n/            HMI text-table and label-library write-back scripts (fstudio_i18n.py, wincc_i18n.py, ebpro_lbl_i18n.py, tw_phrases.tsv)
assets/hmi-autoresize-edit.mjs  hmi-autoresize tool registration (argument checks, action dispatch, result notes)
assets/hmi-autoresize/      HMI auto-resize switch script (wincc-autoresize.ps1), WinCC property database helper (bin/) and source (src/)
assets/hmi-autoresize-workflow.md  HMI auto-resize switch spec (skill body)
assets/dvp-speedview.mjs     Delta instruction-sequence layout for the sidebar pane
assets/dvp-wplview.mjs       WPLSoft instruction-table layout
view/index.js                sidebar host routes (project list / unit body / decode on demand)
view/scan.js                 scans the workspace for decoded projects and runs
view/lad.js                  program body parser (程序.lad and pous/*.txt)
view/tree.js                 project tree: object hierarchy and task assignments
view/entry.jsx               sidebar UI source (bundled into view/client.js)
view/client.js               sidebar UI bundle (must be committed; installs from GitHub do not build)
scripts/build-client.mjs     bundles the sidebar UI
scripts/smoke.mjs            smoke test
```

## Feedback

- Open an issue: https://github.com/taoziliyouchong/dsh-plc-decode/issues — searchable, and others can help.
- Or reach me on QQ: **2171960697** (mention which plugin you installed when adding the contact).

Please include: DSH version, plugin version, the exact error text, and a screenshot.

## License

MIT
