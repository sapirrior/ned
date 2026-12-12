---
name: mcp-usage
description: Discover and safely execute configured Streamable HTTP MCP tools (`list_mcps`, `search_mcp`, `list_tools_mcp`, `run_mcp`) with Automod confirmation handling.
---

# MCP Usage Cookbook

1. **Discover before running**
   - Choose an MCP only when the owner's goal genuinely needs it—never call MCP merely because a server is configured.
   - Use `list_mcps` or `search_mcp` (`query`) to find the right `server_id`.
   - Use `list_tools_mcp` (`server_id`) to inspect exact `tool_name`s, descriptions, and `inputSchema`s before calling `run_mcp`; never guess argument names.

2. **Executing `run_mcp`**
   - Remote MCP tools are **never** registered as top-level tools—always call `mcp` with `action: "run_mcp"`, `server_id`, `tool_name`, and schema-compliant `arguments`.
   - `run_mcp` is checked by Automod before execution:
     - Read-only queries run immediately when clearly read-only.
     - Side-effecting or unrequested actions return `needs_confirmation: true` with an `approval_id`.

3. **When `needs_confirmation: true`**
   - **Never** retry `run_mcp` immediately or work around the block.
   - Ask the owner once, clearly naming the exact MCP server, tool, and key target/parameters, and invite them to confirm (e.g., `"do it"` or `"yes"`). Once they confirm, retry the exact same `run_mcp` call—never reuse an approval for a different tool or target.
   - Note: `mcp` is available only to the main orchestrator (background workers do not have `mcp`). Run any required MCP calls in the main chat and pass the results or workspace files to workers if needed.
