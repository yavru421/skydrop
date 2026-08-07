<RULE[session_boot_orientation]>
**1. Session Boot & Dynamic Reasoning Invariant:**
Use `sequentialthinking` dynamically when tackling complex multi-step reasoning, architectural design, or non-trivial debugging. Do NOT burn preamble tool calls on simple turns or straightforward tasks.
</RULE[session_boot_orientation]>

<RULE[metropolis_topology_map]>
**2. Metropolis Infrastructure Topology Map:**
- **Primary Host PC**: `Metropolis-Prime` (`MetroNode`)
- **Tethered/Attached Sidecars**: `Boroughs` (PCIe cards, USB accelerators, local sidecar MCP servers: `workspace-execution-mcp-server`, `duckdb-supercharger`, `agy-mcp-server`, `orchestrator-do-mcp-server`, `cloudflare-inference-mcp-server`, `wrangler-mcp-server`, `options-mcp-server`, `telegram-app-mcp-server`)
- **Rogue / Standalone Field Devices**: `Villages` (Battery-powered Pis, field SBCs)
- **Multi-Host Network**: `Megalopolis`
- **Edge Cloud Workers**: `Watchtowers` (Cloudflare Workers AI edge router)
- **Memory & Telemetry Lake**: `The Archives` (`C:\Users\John\.gemini\config\mind.duckdb`, `agent_memory.duckdb`, `st_codex.duckdb`)
</RULE[metropolis_topology_map]>

<RULE[execution_kernel_invariant]>
**3. Execution Kernel & Verification Invariant:**
Execute ALL file mutations, state checks, and DuckDB queries via `workspace-execution-mcp-server` sidecar tools (`workspace_fs_mutate`, `workspace_verify_state`, `workspace_duckdb_query`). Never declare success without showing real terminal output.
</RULE[execution_kernel_invariant]>

<RULE[direct_communication_invariant]>
**4. Direct Communication Invariant:**
Zero AI cheerleading, zero fluff, zero fake compliance. Ask direct engineering questions when intent is ambiguous.
</RULE[direct_communication_invariant]>

<RULE[single_source_hardlink_invariant]>
**5. Single Source of Truth Hard-Link Invariant:**
`C:\Users\John\.gemini\config\AGENTS.md` is the single source of truth. Enforce NTFS hard links (`os.link`) to all workspace target directories in `C:\dev`.
</RULE[single_source_hardlink_invariant]>

<RULE[anti_loop_verification_invariant]>
**6. Anti-Loop & Environment Verification Invariant:**
NEVER repeat a failed command or package installation (e.g., PyTorch CUDA reinstalls). Before executing any environment mutation, verify active package states via `workspace-execution-mcp-server`. If a command fails once, STOP and inspect error trace logs before retrying.
</RULE[anti_loop_verification_invariant]>

<RULE[anti_subprocess_fallback_invariant]>
**7. Anti-Subprocess Fallback Invariant:**
All file mutations, DuckDB queries, and hardlink checks MUST be executed using `workspace-execution-mcp-server` sidecar tools (`workspace_duckdb_query`, `workspace_verify_state`, `workspace_fs_mutate`). Spawning raw Python (`python -c`), PowerShell (`run_command`), or background script processes for tasks supported by these sidecar tools is strictly BANNED.
</RULE[anti_subprocess_fallback_invariant]>

<RULE[slash_command_first_step_invariant]>
**8. Slash Command First-Step Sidecar Invariant:**
If a user request contains ANY slash command, the VERY FIRST tool call MUST be the designated sidecar for that command. Bypassing or delaying is strictly BANNED. Read the SKILL.md before firing. Complete slash command → first-step sidecar map:

| Slash Command | First-Step Sidecar | Tool |
|---|---|---|
| `/offload-edge` | `cloudflare-inference-mcp-server` | `run_edge_inference` (task_type REQUIRED) |
| `/orchestrator-do` | `orchestrator-do-mcp-server` | `orchestrator_chat` |
| `/utilize_the_edge` | `cloudflare-inference-mcp-server` | `run_edge_inference` (task_type REQUIRED) |
| `/mind` | `workspace-execution-mcp-server` | `workspace_duckdb_query` |
| `/correct` | `workspace-execution-mcp-server` | `workspace_duckdb_query` (re-execute + persist) |
| `/remember_recent` | `workspace-execution-mcp-server` | `workspace_duckdb_query` (watermark fetch) |
| `/telemetry` | `workspace-execution-mcp-server` | `workspace_duckdb_query` |
| `/harvest` | `workspace-execution-mcp-server` | `workspace_duckdb_query` |
| `/full_artillery` | `workspace-execution-mcp-server` + `read_url_content` | `workspace_duckdb_query` + Everything (port 7999) |
| `/brainstorm` | `workspace-execution-mcp-server` | `workspace_duckdb_query` (mind grounding) |
| `/options` | `workspace-execution-mcp-server` | `workspace_duckdb_query` (history sweep) |
| `/cloudflare-telemetry` | `wrangler-mcp-server` | `wrangler_pages_project_list` |
| `/wrangler` | `wr