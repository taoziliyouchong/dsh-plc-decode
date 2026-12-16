# dsh-plc-decode

<img src="assets/icon-180.png" width="96" align="right" alt="dsh-plc-decode">

[中文](README.md) | **English**

Read PLC project files directly inside [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH): the plugin detects the format from the file header, decodes the project into readable reports and structured data, and provides project diffing, address audits, element-level read/write analysis and ladder-logic reconstruction. Decoded programs can also be browsed block by block in a sidebar pane. The same plugin row also covers HMI projects: screens, controls, tags and addresses; for Weintek EasyBuilder Pro it reads the compiled output of the project and decodes screens, text objects, alarm events and text-library entries; for Delta DIAScreen it decodes screens, elements, addresses, texts, the picture bank and the embedded SQLite database, audits the read/write address fields of controls, and can rewrite existing `.dpa` control addresses to a new file with `dpa-edit`. For Delta WPLSoft `.dvp`, `dvp-edit` can rewrite device comments or swap equal-length records to a new file and check the result statically.

**Read-only by default**: decoding, diffing and checking never modify the source files. The editing side (binary `.project` edits, `.dvp` device-comment and equal-length record edits, direct `.dpa` control-address edits) ships the specs, criteria, reference implementations and dedicated tools — you perform the write yourself, keep your own backup first, run the post-edit checks, and only the editor can tell whether it opens. The headless (`--noUI`) script interface is used for read-only diagnostics only.

## Supported files

| Header | Format | Decoder |
|---|---|---|
| `50 4B 03 04` (ZIP) | CoDeSys V3.5 / LeadSysStudio `.project` (incl. Leadshine) | Bundled Python script: unpack → string table → restore POU ST sources |
| `57 01 01 00` | Delta WPLSoft / ISPSoft `.dvp` | Bundled Python script: file structure / section comments / device comments / instruction table |
| `53 48 33 00` (SH3) | Siemens S7-200 SMART `.smart` | Embedded Node decoder: blocks / instruction records / operands / user and system symbol tables |
| `44 45 4D 00` (DEM) | Siemens S7-200 SMART `.smartlib` | Embedded Node decoder: library variables and comment stream |

> Leadshine LeadSysStudio saves CoDeSys-format `.project` files; they decode through the same path: ST sources go to `pous/<POU>.txt`, and `/codesys-check` runs an equivalent compile check (struct members, array bounds, calls, address uniqueness, undeclared symbols).

### HMI projects

| File | Brand | Decoded |
|---|---|---|
| `.hmismart` | Siemens WinCC flexible SMART (Smart Line) | Database direct read: screens / objects / texts (with screen attribution) / tags; without a local LocalDB it falls back to a binary scan that yields only object names and unattributed texts; sibling `{{GUID}}.data` still adds tag names, control names, binding candidates and the type table |
| `.fsprj` or a folder containing `HMI\Frame` | Flexem FStudio | Screens / controls / control addresses (from `HMI\System\fs2.s3db` and `Bin\fshmi.bin`) |
| `.nbp` | Omron NB-Designer | Screens / controls / addresses (XML) |
| `.mcp` / `.mcgs` | MCGS / LSTP Studio | Screens / tags / alarms / strategies (Access database) |
| `.emtp` / `.exob` | Weintek EasyBuilder Pro | Screens / text objects / alarm events / text library (the `.emtp` body is encrypted; the plugin reads the compiled `.exob` of the same project) |
| `.dpa` | Delta DIAScreen | Screens / elements / states / address bindings / texts / picture bank / embedded SQLite database (container = BMP thumbnail + gzip, body is XOR-ed INI) |

## Install

Prerequisites:

- DSH desktop app (the plugin runs inside DSH; the Node version follows DSH);
- Python 3.9+ on `PATH` for `.project` / `.dvp` (standard library only, no `pip install`);
- Python is not needed for `.smart` / `.smartlib`;
- `.hmismart` database reading needs SQL Server LocalDB (WinCC flexible SMART ships the `WINCCFLEX2022` instance; `MSSQLLocalDB` is tried next; with neither, decoding falls back to a binary scan);
- building the screen｜text Excel needs Python `openpyxl`;
- requires DSH >= 0.3.0-rc.2.

```sh
dsh plugin --profile web add github:taoziliyouchong/dsh-plc-decode
```

Restart DSH afterwards. The plugin has no npm runtime dependencies.

## Usage

### Tools (invoked by the model)

| Tool | Purpose |
|---|---|
| `plc-decode` | Unified entry: detect the four PLC formats and dispatch; args `file`, optional `outDir` |
| `smart-pou-structure` | Internal structure of one POU: interface parameters (L-area address + type), box-level instruction chain, call sites and arguments |
| `smart-lad` | Ladder reconstruction: per block and network, the LAD instruction sequence (LD/A/O/AN/ON, EU/ED, LPS/LRD/LPP, coils, comparisons, instruction-box placeholders) |
| `smart-opcal` | Comparison-instruction syntax check: line-by-line against the STL exported from the same project |
| `smart-ladder-elements` | Element-level read/write judgement for one address (or a batch) |
| `smart-net-trace` | Network trace: elements, write coils, boxes and constants in offset order |
| `smart-box-pins` | Box pin table: pin name = actual argument for library call boxes (MBUS_CTRL, MBUS_MSG, TON, CTU, MOV_*, …) |
| `smart-pin-dump` | Byte-level location: all occurrences of an address, or the operand records inside an offset range |
| `smart-var-usage` | Variable audit: all references, other address forms over the same bytes, write-point judgement |
| `smart-free-space` | Address usage and free ranges: pick new addresses before extending a program |
| `smart-conflict` | Address conflicts: overlaps (real / suspected / registered only) and fragmented free space |
| `smart-diff-project` | SMART project diff: block list, call chain, I/O references, symbol table |
| `codesys-diff-project` | CoDeSys project diff: POU list, real logic changes, whitespace, string table, object table |
| `hmi-decode` | HMI unified entry: identifies `.hmismart` / `.fsprj` / `.nbp` / `.mcp` / `.emtp` / `.exob` / `.dpa` and processes it (`.hmismart` via database direct read) |
| `hmi-diff-project` | HMI project diff for two `.hmismart` files: start screen, screen records, screen names, companion files |
| `ebpro-decode` | Weintek EasyBuilder Pro: decode screens / text objects / alarm events / text library from the compiled `.exob` |
| `ladder-auto` | Auto ladder: read a `.smart` project and render box-style text ladders per block/network (`block`, `net`) |
| `ladder-dvp` | Delta `.dvp` → text ladder, optionally limited to a line range |
| `ladder-from-stl` | Statement list (STL) → text ladder plus a mechanical explanation per network |
| `ladder-render` | Render a network description (spec JSON) into the fixed text-ladder layout |
| `codesys-edit-check` | Post-edit container check: compare zip entry order, compression and attributes against a baseline, list byte-different entries (run after editing in place) |
| `codesys-libs` | Read-only library check: copy the project to a temp directory, have the editor open/close only that temporary copy headlessly, and list the editor's "cannot open library" messages |
| `codesys-open-check` | Read-only open check: copy to a temp directory, have the editor open/close only that temporary copy headlessly, and answer "can the IDE load it" (run after every edit) |
| `dpa-edit` | Delta DIAScreen `.dpa` control-address editor (pure binary, starts no software): `list` reads screens / elements / existing address fields, `set` changes only the existing read/write address fields of the named elements and writes to a new file (output must differ from the original), `check` verifies container, length, gzip and the changed range against the original |
| `dvp-edit` | Delta WPLSoft `.dvp` controlled editor (experimental, starts no software, writes a new file and keeps the original): `list` locates the used-grid byte count / columns / line table / Device Comment read-only, `set-comment` rewrites GBK plain-text device comments only, `patch-records` swaps equal-length 5-byte records only at the exact expected hit count, `check` compares structure invariants and the actual diff against a baseline; opening or compiling must be confirmed by a person in WPLSoft |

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
| `/smart-diff <old> <new>` | SMART project diff |
| `/smart-free-space <.smart>` | Address usage and free ranges |
| `/smart-conflict <.smart>` | Address conflict audit |
| `/smart-ladder <.smart> [address]` | Element-level read/write judgement |
| `/smart-lad <.smart> [block] [network]` | Ladder reconstruction (LAD instruction sequence) |
| `/smart-opcal <.smart> <exported.awl>` | Comparison-instruction syntax check |
| `/hmi-decode <.hmismart / .fsprj / .nbp / .mcp / .emtp / .exob / .dpa> [outDir]` | HMI project decode |
| `/hmi-diff <old .hmismart> <new .hmismart>` | HMI project diff |
| `/ladder on\|off\|status` | Ladder switch (off by default; takes effect immediately) |
| `/ladder-auto <.smart> [block] [net] [out.txt]` | Render a `.smart` project |
| `/ladder-dvp <.dvp> [from] [to] [out.txt]` | Render a `.dvp` project |
| `/ladder-stl <stl.txt> [out.txt]` | Statement list → ladder + explanation |
| `/ladder-spec <spec.json> [out.txt]` | Render a spec JSON |
| `/plc-calibrate <format> <bytes or cmd:XX> <name> [note]` | Record an unresolved byte/opcode in the calibration table; later decodes use the name |

### Bundled skills (load by name)

| Skill | What it covers |
|---|---|
| `plc-decode-workflow` | Decoding ground rules: get the export first, pair every judgement with a check, two CoDeSys traps, a route for new formats |
| `smart-read-project-workflow` | Reading .smart / .smartlib: container → blocks → instructions → operands → symbol tables, format constants, read/write judgement and limits |
| `delta-dvp-workflow` | Reading .dvp: decoding flow, instruction-encoding reference, known limits |
| `codesys-edit-workflow` | Editing `.project`: container and record-container format, the two "rebuild byte-for-byte before editing" criteria, a working parse/build implementation, post-edit checks and known limits; headless is read-only diagnostics and saving in the IDE is done by a person in the visible UI |
| `dpa-edit-workflow` | Direct binary editing of Delta DIAScreen `.dpa` control addresses: container and body structure, editable field boundaries, length and gzip re-encoding, post-edit structure and change-scope checks |
| `delta-dvp-edit-workflow` | Editing Delta WPLSoft `.dvp` directly: grid columns and 5-byte cells, header used-grid byte count, line-table column/step entries, GBK device comments, controlled equal-length address swaps and comment edits, post-edit static checks and the human open/compile boundary |
| `hmi-decode-workflow` | Reading HMI formats (.hmismart database read, .dpa, …) |
| `ladder-workflow` | Ladder text layout rules and auto-rendering |

## Output

By default the plugin writes to `解码归档/<platform layer>/<project folder name>/` in the **workspace**: the archive root holds one directory per platform (台达DVP, CoDeSys, 西门子SMART, 其他) and the project sits inside it. The folder name is used rather than the file name, so same-named projects in different folders do not overwrite each other; when one folder holds several project files, `<folder>_<file>` is used. Pass `outDir` to override.

| Format | Main files |
|---|---|
| `.project` | `00-索引.md` (read this first), `pous/<POU>.txt` (ST sources), `工程内容报告.md`, `全部字符串.txt`, `对象表.md`, `项目树.md` |
| `.dvp` | `00-索引.md`, `解码报告.md` (structure / section comments / device comments / instruction table) |
| `.smart` / `.smartlib` | `00-目录.md` (read this first), `解码报告.md`, `程序.lad`, `元素记录.tsv`, `符号地址.tsv`, `分析.md`, `记录.json`, `字符串全录.txt` |
| `.hmismart` | `HMI解码报告.md`, `00-格式说明.md`, `10-画面.tsv`, `11-元件.tsv`, `12-文本.tsv`, `13-变量.tsv`, `14-对象类型.tsv`, `15-屏上文本.tsv`, `16-地址对照.tsv`; binary-scan output when no LocalDB |
| `.fsprj` | `画面.tsv`, `控件.tsv`, `控件地址.tsv`, `变量.tsv` |
| `.nbp` / `.mcp` | `解码报告.md` plus screen/control (or tag/alarm/strategy) JSON |
| `.emtp` / `.exob` | `HMI解码/HMI解码报告.md` + `00-格式说明.md`, `10-画面.tsv`, `11-文字对象.tsv`, `12-报警事件.tsv`, `13-文字库.tsv`, `08-统计.json` |
| `.dpa` | `HMI解码报告.md`, `08-统计.json`, `10-画面.tsv`, `11-元件.tsv`, `12-状态.tsv`, `13-地址表.tsv`, `14-文字.tsv`, `15-变量映射.tsv`, `16-地址引用明细.tsv`, `17-内嵌库.tsv`, `18-二进制清单.tsv`, `19-口令与权限.tsv`, `20-图片/`, `21-控件地址体检.tsv` (read/write address format and required-address audit with passing rows), `30-宏/`, `90-全量记录.jsonl` |

## Sidebar overview

The right sidebar gets a "PLC program" pane: it scans the session workspace's `解码归档` for decoded projects, lists blocks and networks, and shows the network you pick. It only reads decoded output and never touches project files.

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

Add `archiveDir` to this plugin's row in the profile `cordis.patch.yml` (`$DSH_HOME/profiles/<profile>/cordis.patch.yml`):

`archiveDir` is the archive **root**: a relative path resolves against the current session workspace, an absolute path is used as is; the default is `解码归档`. Restart DSH after changing it; `/plc-archive` shows the effective value, and `outDir` overrides it for a single run.

The smart `记录.json` is the input of the analysis tools (address usage, variable usage, …) and also the marker that identifies a decoded directory. The report header carries a **source fingerprint** (file size + mtime); re-check it after the project changes.

## Editing projects

### `.project`

CoDeSys V3.5 `.project` only: strip blank lines, change text, remove declarations, adjust task call entries, remove persistent variables in all three places. The package ships the format, the criteria and working implementations, not fixed buttons — what to change is up to the task at hand, and whether it may be changed is decided by two criteria: an object may only be touched after it can be rebuilt byte-for-byte from the parse; the result must decode back correctly. You perform the write, with your own backup first.

- Spec: the bundled skill `codesys-edit-workflow` (load by name) — container and record-container format, last record has no terminator, inserting text touches only the string table and the target section, deleting objects keeps `.object`/`.meta` pairs and the task call count in sync, persistent variables live in three places.
- Reference implementation: `assets/codesys-tools/quick_edit.py` — import it and write your own edit (`read_varint` / `split_file` / `load_strings` / `parse_container` / `build_container`); `--check` only rebuilds and compares (writes nothing), `--strip-blank` is one example of an edit.
- Text-record binary library: `assets/codesys-tools/st_edit.py` — `ProjectTextEditor(path)` reads `.object` text records by section (`object_sections`), replaces a whole section's lines with `set_section_lines`, and `save(out_path)` writes a new file after checking the old string table can be rebuilt byte-for-byte; it starts no IDE and leaves other objects, meta, configuration and cache entries untouched.
- Headless is read-only diagnostics: the `--noUI` script interface is only for reading diagnostics. The plugin ships no headless write tool — new objects that only the software can generate, or changes that the software itself must save, are created/saved by a person in the visible LeadSys UI; everything else is written directly in the binary format, decoded again to verify, and finally opened in the visible UI by a person.
- Post-edit check: `/codesys-verify <edited project> [original]` (checks `structure` / `objpair` / `storefmt` / `taskcalls` / `orphans` / `persistent` / `emptyseg` / `addrspan` / `identref` / `varset` / `indent` / `fastcmp` / `zip-format`; `--list`, `--only` / `--skip`, `--extra` to extend); `codesys-edit-check` compares against the pre-edit copy for zip entry order, compression and attributes.
- Sampled-value rule: encoder positions, counter values, speeds and similar quantities that may change several steps within one cycle are captured with ranges, hysteresis, latching, change detection or hardware capture, not by equality to one specific value. `fastcmp` scans ST for single-equality comparisons involving such values and reports them; a passing static check does not prove the dynamic semantics, so the sampling path still needs a human review. Rules live in the bundled skill `codesys-edit-workflow`.
- Libraries and open check: `codesys-libs` copies the project to a temporary directory, has the editor open/close only that temporary copy headlessly, and reports the editor's "cannot open library" text; `codesys-open-check` has the editor open that temporary copy read-only and answers whether it loads — hand-built objects and cross-project copies are caught only here. The project at its original path is never handed to the headless process.
- Editor location: these tools need a local LeadSys Studio; the path and profile come from tool arguments, `LEADSYS_STUDIO_EXE` / `LEADSYS_PROFILE`, or the install's `CODESYS\Common` directory. When it cannot be found the tool says what is missing instead of guessing.
- Only the editor can tell whether it opens: a decoder that accepts the file is not proof the IDE loads it; a human must open it. After the IDE saves the project, decode it again before trusting any earlier result.

### `.dpa` control addresses

The modification side for Delta DIAScreen `.dpa` does one thing: rewrite **existing** variable-address fields of Element records (`ReadVar`, `WriteVar` and numbered members of that family). It edits the binary directly, starts no DIAScreen and calls no headless software interface.

- Tool `dpa-edit`: `list` reads screen numbers/names, element numbers and existing address fields first; `set` writes the new values in `changes` (each item has `screen`, `element`, `fields`) to the new file named by `output`, which must differ from the original so the original project stays untouched; `check --orig` verifies container, records, embedded blocks and the set of changed fields against the original.
- Boundaries: only address field values change; the original connection prefix and every other byte are preserved. When a value changes length, the header body length, XOR body, gzip and CRC are updated in sync. No adding/deleting controls and no editing macros, pictures, embedded databases or other fields; adding controls, editing macros or deleting elements is done by a person in the visible DIAScreen UI.
- Rules live in the bundled skill `dpa-edit-workflow` (load by name); the internal script is `assets/diascreen-tools/dpa_tools.py`. Besides the tool's own mandatory checks, decode the result again to verify screens, elements and addresses; whether DIAScreen opens it is confirmed by a person.

### `.dvp` device comments and equal-length records

The modification side for Delta WPLSoft `.dvp` offers two controlled actions only: rewrite the GBK plain-text device comments in `Device Comment`; swap 5-byte records inside the program grid with equal length at an exact expected hit count. It writes a new file only, starts no WPLSoft and leaves the original untouched.

- Tool `dvp-edit`: `list` locates the header used-grid byte count, columns, line table and `Device Comment` read-only; `set-comment` rebuilds only the comment text from `updates` (`{address: comment}`), adding new entries, rewriting existing ones or deleting with an empty string, with single-line text encodable in GBK; `patch-records` takes `changes` (each item has `from` and `to` as 10-digit hex for 5-byte records, plus `expect` as the exact hit count) and matches whole cells only inside the program grid, writing nothing if any hit count differs; `check --baseline` summarizes structure invariants, comment differences, changed ranges and changed 5-byte cells against the baseline. `set-comment` and `patch-records` require `output`, which must differ from the original.
- Boundaries: a comment-only edit leaves the program area, header and tail bytes untouched; an equal-length cell swap changes neither column count, row length nor line table. Cell positions carry series/parallel meaning, so cells are never reordered or empty slots compressed; closing encodings of comparison and branch cells are not swapped based on a read-side rendering. When a WPLSoft version or model stores the line table in an unrecognised encoding, the tool says so, covers only the recognised parts and performs no row-level edits. A passing static check only means the structure is self-consistent; opening, compiling and running must be confirmed by a person in visible WPLSoft. Inserting columns, cloning rows or enlarging DBON/windows remains experimental and is not promised by this tool.
- Rules live in the bundled skill `delta-dvp-edit-workflow` (load by name); the internal script is `assets/dvp-tools/dvp_edit.py`.

## Known limits

- Editing `.project`: direct binary editing covers CoDeSys V3.5 family projects (including LeadSysStudio-saved ones) only; Delta `.dvp` has its own editing side and Siemens `.smart` is out of scope. Changing `A` values, `cfg` entries other than the record count, and `type` is unverified; never delete string-table entries (indices shift and every object breaks); leave the user/password hashes in the project root object alone.
- Editing `.dvp`: only the recognised program-grid and `Device Comment` structure is covered; device comments and equal-length cell swaps are the controlled actions, and no other edit is offered as a general capability. Saved variants whose line-table encoding is not recognised get no row-level edits. A passing static check does not replace opening, compiling or running the file in WPLSoft.
- Editing `.dpa`: only existing control read/write address fields can change; no adding/deleting controls, editing macros or embedded blocks. The `dpa-decode` control-address audit flags missing or malformed read/write addresses from field format and widget-role duties; it is a static hint, and the final word is DIAScreen compiling/opening the file.

- HMI projects: `.hmismart` is a SQL Server database file; the screen / object / text attribution chain comes from joining its tables. Without a local LocalDB, decoding falls back to a binary scan that yields only object names and unattributed texts. Sibling `{{GUID}}.data` (ES2RT stream) still adds tag names, control names and binding candidates. Without tags, a FStudio project keeps control addresses only in the action table of `Bin\fshmi.bin`. MCGS decoding needs a sample to verify against.
- Weintek EasyBuilder Pro: the `.emtp` body is compressed and encrypted, so only the compiled `.exob` of the same project can be read; the tables reflect the project **at compile time** (recompile first if the project changed). The compiled output carries only the source language, no translations. Screen membership is inferred from object-stream segments; x/y/w/h in the tables are text-box metrics, not screen coordinates.
- Delta DIAScreen: element `Type` / `SubType` are widget type codes with no published table, so the tools judge usage from addresses and texts instead of naming them. Pictures are element bitmaps, not screen captures (assembling the full screen from element coordinates is out of scope).
- Pin-level arguments of library call boxes (e.g. Slave / RW / Addr / Count / DataPtr of MBUS_MSG) cannot be decoded; the tools say so instead of guessing.
- Encrypted or specially compressed projects may fail to decode; the decoder reports an error rather than a half-true result.
- Ladder series/parallel topology is reconstructed from instruction records (validated network-by-network against official STL exports); library call regions without standard box headers are not covered.
- Inferred instruction names are marked with `?`; undecoded names keep the raw form `??xx`.

## Development

```sh
npm run check                 # syntax check
npm run smoke                 # load the plugin and verify registrations (30 tools / 23 commands)
npm run smoke -- <project>    # additionally decode one real project end-to-end
npm run build:client          # rebundle the sidebar UI after editing view/entry.jsx
npm run check:client          # verify view/client.js matches its source
npm pack --dry-run            # inspect package contents (node_modules and publish/ must not be inside)
```

## Structure

```
index.js                     plugin entry: tool and command registration, format dispatch, SMART decoder
hmi.js                       HMI decoding module (tools/commands/skill registration, called by index.js)
ladder.js                    ladder rendering module (off by default, /ladder on; called by index.js)
assets/decode-pack.mjs       decoded-output writer (indexes, tables, records)
assets/smart-lad.mjs         ladder reconstruction script (used by smart-lad)
assets/smart-opcal.mjs       comparison-instruction syntax check script (used by smart-opcal)
assets/smart-read-project-workflow.md  .smart/.smartlib reading methodology (skill body)
assets/plc-decode-workflow.md decoding ground rules (skill body)
assets/delta-dvp-workflow.md Delta DVP reading and programming aid (skill body)
assets/smart-net-trace.mjs   network trace script (used by smart-net-trace)
assets/codesys-tools/        CoDeSys / DVP decoding Python scripts (standard library only)
assets/codesys-tools/check_project.py  static semantic check after decoding (used by `/codesys-check`)
assets/codesys-tools/check_edit.py     post-edit check (records / object pairs / task calls / persistent vars / address overlaps / sampled-value equality)
assets/codesys-tools/quick_edit.py     reference implementation for `.project` edits (parse / rebuild / strip-blank example)
assets/codesys-tools/st_edit.py        binary text-record editing library for `.project` (replace section lines, check string table rebuild)
assets/codesys-tools/test_check_edit.py  regression tests for address-width rules and the sampled-value equality check
assets/codesys-edit-workflow.md  editing spec (skill body)
assets/dpa-edit-workflow.md  direct `.dpa` control-address editing rules (skill body)
assets/diascreen-tools/dpa_tools.py  `.dpa` control-address list/set/check implementation (used by dpa-edit)
assets/delta-dvp-edit-workflow.md  direct Delta `.dvp` editing rules (skill body)
assets/dvp-tools/dvp_edit.py  Delta `.dvp` comment / equal-length swap / static check implementation (used by dvp-edit and `/dvp-edit-check`)
assets/hmismart-db.mjs      .hmismart database direct read (attach LocalDB, screens/objects/texts/tags)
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
assets/smart-ladder-auto.mjs .smart auto renderer (used by ladder-auto)
assets/pack-ladder.mjs       pack every block of a .smart project into one text-ladder file (batch rendering)
assets/dvp-ladder.mjs        .dvp auto renderer (used by ladder-dvp)
assets/platform.mjs          project extension → archive platform layer
assets/dvp-quickread.mjs     address index and quick reads used by the sidebar pane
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
