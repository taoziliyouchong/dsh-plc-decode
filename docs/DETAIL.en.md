# PLC and HMI project decoder (dsh-plc-decode)

Read and perform controlled edits on industrial engineering projects in DeepSeek Harness: formats are identified by content and decoded into source code, text ladder diagrams, semantic indexes and structured tables that the AI can read in sections by object, network, address or symbol, with block-by-block browsing in the right sidebar. Project originals are read-only by default and edits are written to new files.

See the bundled `README.md` for installation and uninstall steps.

## Supported project formats

- **CoDeSys / LeadSysStudio `.project`**: exports ST source for each POU, call and read/write indexes, and quick-read navigation; supports controlled text, declaration, record and persistent-variable edits, action objects, static equivalence-compile checks and post-edit checks.
- **Delta WPLSoft / ISPSoft `.dvp`**: decodes segments, device comments and instruction lists; supports device comment edits, equal-length cell swaps, template-based or instruction-level network insertion and signal-map analysis.
- **Siemens S7-200 SMART `.smart` / `.smartlib`**: decodes blocks, native LAD text ladders and symbol tables from the embedded parser; supports section comments, VW variable labels, targeted LAD network edits and network insertion.
- **Omron CX-Programmer `.cxp` / `.cxt`**: decodes rung mnemonics, variable tables and read/write indexes (pure Node implementation, no Python required).
- **Common HMI projects**: supports screen, control and address decoding for WinCC flexible SMART (`.hmismart`), FStudio (`.fsprj`), EasyBuilder Pro (`.emtp` / `.exob`), NB-Designer (`.nbp`), McgsPro (`.mcp`) and DIAScreen (`.dpa`), as well as editing common text tables and label libraries.

## Everyday use

- After decoding, start with the quick-read and navigation files in the archive folder and fetch details in sections with the context tool `plc-context` by object, block, network or address instead of reading the whole report. The optional `reuse` flag on the main `plc-decode` tool defaults to `false` (always re-decode); set it to `true` to reuse an existing archive whose source size and modification time still match. Sidebar decoding and the main tool share the same archive naming rules and write source records, so sidebar outputs can be reused directly by `reuse` and `plc-context`.
- The `.dpa` control-address audit checks address format and widget-role required fields; system actions and valid internal HMI addresses are listed separately and are not counted as errors.
- After editing a CoDeSys project, choose the scope in `codesys-edit-check` (container and open marker, full post-edit checks, or static equivalence-compile checks); other platforms' edit tools run structural self-checks before writing.
- Software open verification runs on an isolated hidden desktop or in `--noUI` mode against a temporary copy by default, never switching desktops, stealing focus or touching the clipboard; compilation and download to a real machine are confirmed by a person.

## Runtime environment and permissions

- **Required**: Windows 10/11 (the plugin uses Windows file associations, registry install info and hidden desktops). Keep workspaces in a user-created, writable folder rather than a drive root.
- **Required (session permission)**: decoding and editing require at least `workspace-write` session permission (read-only sessions cannot write decoded outputs). Hidden software open may need a higher-permission session if blocked by desktop permissions; when software itself requires UAC elevation, the hidden desktop does not silently elevate and reports not passed.
- **Optional**: Python interpreter path (if unset, the bundled DSH Python runtime is preferred for `.project` and `.dvp` decoding; `.smart` and Omron `.cxp/.cxt` decoding do not need Python).
- **Optional**: LeadSys Studio path and profile settings (auto-detected from environment variables, registry and common install folders; when not found, tools list the paths checked, or pass them per call / set `leadsysExe` / `leadsysProfile` in plugin config).
- **Optional**: software hidden open verification (if you never call open-check tools, no brand software is needed locally and pure decoding and static checks still work).

## Edit and verification boundaries

- All direct-edit tools require the output path to differ from the input original (including paths resolving to the same file via directory junctions or symlinks). If the output already exists it is refused by default; pass `overwrite: true` explicitly to overwrite that output. Originals are always kept.
- Static decoding and static checks do not equal a passing compile: compilation, download and runtime behaviour are subject to verification on the real machine with the vendor's software.
