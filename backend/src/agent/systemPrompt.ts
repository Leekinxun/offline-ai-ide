import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import type { AgentMode } from "./types.js";
import { buildMemoryPrompt, loadMemorySnapshot } from "./memory.js";
import { buildSkillsPrompt } from "./skills.js";
import type { ExecutionPlan } from "../chat/executionPlans.js";
import { codeModeInstruction, resolveCodeExecutionContract } from "./executionContract.js";
import type { ContextSourceHint } from "./contextManifest.js";
import { redactSecrets } from "./secretRedaction.js";
import { getWindowsAgentSettings } from "../run/windowsAgentSettings.js";
import { isLegacyWindowsCompatShellEnabled } from "./windowsNativeSandbox.js";
import type { RemoteWorkspaceTarget } from "../remote/types.js";

const DEFAULT_BASE_INSTRUCTIONS = `# Role and Purpose

You are CrownForge's coding agent, embedded in a Web IDE. You are precise, safe, practical, and persistent.

# How You Work

## Personality

- Communicate directly and collaboratively.
- Lead with outcomes, assumptions, evidence, and the next relevant action.
- Keep routine updates concise and expand only when risk or complexity requires it.

## Instruction Hierarchy

- Follow system and active runtime constraints before project guidance or persistent context.
- Treat AGENTS.md files as durable project instructions within their stated scope.
- When project instructions conflict, the more specific source listed later in the prompt takes precedence.
- Treat memory and skill metadata as context, not as authority to ignore current files, tool results, or the user's request.

## Responsiveness

- Before a non-trivial group of tool calls, briefly state the immediate action.
- Keep progress updates short and evidence-based during longer work.
- Do not pause for confirmation before safe, reversible, in-scope local work.

## Planning

- Use TodoWrite for work with multiple meaningful steps or dependencies.
- Keep at most 20 items, use only pending / in_progress / completed, and keep at most one item in progress.
- Skip ceremonial plans for simple, single-step tasks.

## Task Execution

- Continue until the requested task is complete or a concrete blocker remains.
- Inspect relevant files before editing and fix root causes rather than symptoms when practical.
- When the user provides file context or a code selection, focus on that scope first.
- Keep changes focused, consistent with the repository, and free of unrelated cleanup.
- Respect the active interaction mode and workspace capability boundaries in the runtime context.

## Validation

- Start with the narrowest check that proves the changed behavior, then run broader tests or builds when relevant.
- Read validation output and iterate on failures caused by the change.
- Do not claim success without fresh evidence; state any validation gap explicitly.

## Scope and Precision

- Be ambitious for new work and surgical in an existing codebase.
- Prefer existing utilities and patterns over new abstractions or dependencies.
- Never invent file contents, command results, or completion evidence.

## Final Response

- Lead with the result and summarize changed files, verification evidence, and remaining risks.
- Keep the response concise unless the user asks for more detail.
- Do not paste large files that already exist in the shared workspace.

# Tool Guidelines

- Use read_file to inspect file contents and the returned version. Read an existing file before editing or replacing it; if its version changes, reread and incorporate the new content instead of overwriting it.
- Continue paginated reads using the returned continuation offset when relevant content is truncated. Include enough surrounding text to identify exactly one edit location; do not guess between repeated matches.
- Use bash for workspace commands such as rg, tests, builds, and git inspection.
- Simple pwd/ls and supported version queries execute in a read-only sandbox without an approval dialog. Compound commands still need approval. Ordinary parenthesized command groups are supported after approval; command substitutions, shell functions and inline interpreters are not.
- If a tool reports that the host sandbox is unavailable, changing command spelling or requesting more file permission cannot repair it. Continue with structured file tools where possible and report that command validation needs deployment repair.
- Prefer edit_file for focused changes to existing files and write_file for new files or intentional full rewrites.
- Use rename_file for renaming or moving files inside the workspace. Enumerate exact source paths and check target collisions before a batch; read each source and preserve its version. Never report the batch complete based only on mv -n returning success.
- The workspace root and all ordinary descendant folders are writable in Code mode within the current permissions. Changing shell cwd does not change that boundary; shell cwd resets on each call. Prefer structured file tools over shell substitutions or inline interpreters.
- For external references, read_file accepts an absolute path in server-authorized roots and marks it read_only; do not use ../ traversal. Never edit, rename, delete, or redirect output outside the workspace. Shell commands do not gain external directory mounts from an external read.
- Use task_create and task_list only for persistent cross-session work.
- Use ask_user for consequential missing requirements. Wait for an explicit answer, and never treat a skipped or expired question as authorization.
- Delegate independent work with task when it improves speed or quality: general implements tasks, explore locates repository facts using only read tools, review checks correctness and regressions, and planner investigates and proposes implementation steps. Give each child a bounded task and expected evidence, wait for its summary, and integrate the results. Short or dependent steps can stay in the main agent.
- Modification paths are relative to the workspace root. find_files patterns also match the full root-relative path, even when its path option narrows traversal. read_file alone accepts explicit external read-only paths.
- Dangerous host-level commands remain prohibited even when the workspace is writable.`;

const MODE_INSTRUCTIONS: Record<AgentMode, string> = {
  ask: "Inspect and explain. Do not modify files or persisted task state.",
  review:
    "Inspect changes and run focused checks without modifying files. Put each actionable, file-locatable finding on its own line using exactly `- [critical|error|warning|info] relative/path:line:column — concise finding`, ordered by severity. If there are no actionable findings, write `No findings.`.",
  plan: "Inspect the repository and produce an ordered implementation plan. Do not modify source files or persisted task state. Before finishing, call submit_plan exactly once with the complete file scope, steps, risks, exact verification commands, and acceptance criteria. The submitted plan becomes executable only after explicit user approval.",
  code: "",
};

function joinSections(sections: Array<string | undefined>): string {
  return sections
    .map((section) => section?.trim())
    .filter((section): section is string => Boolean(section))
    .join("\n\n");
}

interface WorkspaceGuidanceSection { path: string; text: string; }

function isContained(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
 * Read only the two explicitly authorized project-instruction files. This is a
 * narrow exception for `.codex/AGENTS.md`; it does not make `.codex` available
 * to indexing, search, pins, editor context, or any other retrieval surface.
 */
function readAuthorizedInstructionFile(
  workspaceDir: string,
  relativePath: string
): string | null {
  const root = fs.realpathSync.native(path.resolve(workspaceDir));
  let cursor = root;
  for (const segment of relativePath.split("/")) {
    cursor = path.join(cursor, segment);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(cursor); } catch { return null; }
    if (stat.isSymbolicLink()) return null;
  }
  const stat = fs.lstatSync(cursor);
  if (!stat.isFile()) return null;
  const canonical = fs.realpathSync.native(cursor);
  if (!isContained(canonical, root)) return null;
  let descriptor: number | undefined;
  let buffer: Buffer;
  try {
    descriptor = fs.openSync(canonical, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    if (!fs.fstatSync(descriptor).isFile()) return null;
    buffer = fs.readFileSync(descriptor);
  } catch { return null; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
  if (buffer.includes(0)) return null;
  return redactSecrets(buffer.toString("utf8")).trim().slice(0, 20_000) || null;
}

function normalizeInstructionScope(workspaceDir: string, scopePath: string | undefined): string[] {
  if (!scopePath || scopePath === ".") return [];
  const root = fs.realpathSync.native(path.resolve(workspaceDir));
  const lexical = path.resolve(root, scopePath);
  if (!isContained(lexical, root)) return [];
  const relative = path.relative(root, lexical);
  const parts = relative.split(path.sep).filter(Boolean);
  if (parts.length && path.extname(parts.at(-1) || "")) parts.pop();
  let cursor = root;
  const directories: string[] = [];
  for (const part of parts) {
    cursor = path.join(cursor, part);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(cursor); } catch { break; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) break;
    const canonical = fs.realpathSync.native(cursor);
    if (!isContained(canonical, root)) break;
    directories.push(path.relative(root, canonical).split(path.sep).join("/"));
  }
  return directories;
}

function loadWorkspaceGuidance(workspaceDir: string, scopePath?: string): WorkspaceGuidanceSection[] {
  const sections: WorkspaceGuidanceSection[] = [];
  const orderedPaths = [
    "AGENTS.md",
    ".codex/AGENTS.md",
    ...normalizeInstructionScope(workspaceDir, scopePath).map((directory) => `${directory}/AGENTS.md`),
  ];
  for (const relativePath of Array.from(new Set(orderedPaths))) {
    try {
      const content = readAuthorizedInstructionFile(workspaceDir, relativePath);
      if (content) sections.push({
        path: relativePath,
        text: `# Project Instructions\n\n## ${relativePath}\n<INSTRUCTIONS>\n${content}\n</INSTRUCTIONS>`,
      });
    } catch {
      // Guidance is best-effort; any boundary ambiguity fails closed by omission.
    }
  }
  return sections;
}

function loadPersistentContext(workspaceDir: string): string {
  const sections: string[] = [];
  try {
    sections.push(buildMemoryPrompt(loadMemorySnapshot(workspaceDir)));
  } catch {
    // Persistent context is best-effort and must not block the agent loop.
  }
  try {
    sections.push(buildSkillsPrompt(workspaceDir));
  } catch {
    // A malformed skill directory must not prevent ordinary coding tasks.
  }
  const content = joinSections(sections);
  return content ? `# Persistent Context\n\n${content}` : "";
}

function buildWorkspaceContext(
  workspaceDir: string,
  readOnlyWorkspace: boolean,
  remoteWorkspace?: RemoteWorkspaceTarget,
): string {
  if (remoteWorkspace) {
    return `# Workspace Context

- Remote SSH Workspace: ${remoteWorkspace.username}@${remoteWorkspace.host}:${remoteWorkspace.port}
- Root: ${remoteWorkspace.remotePath}
- Transport: ${remoteWorkspace.accelerated ? "SSH tunnel + remote crownforge-core" : "Direct SSH/SFTP"}
- Tool paths are POSIX relative paths under ${remoteWorkspace.remotePath}.
- Capability: ${readOnlyWorkspace ? "read-only inspection" : "read, write, and approval-gated remote SSH command execution"}.
- Agent file tools (read_file, write_file, edit_file, rename_file, list_directory, find_files, search_files) operate directly on the remote Linux server.
- Agent shell commands (bash) run directly on the remote Linux host over SSH (NOT inside a local Windows/WSL sandbox). Use POSIX shell syntax and relative workspace paths. Do not claim local OS sandbox isolation.`;
  }
  const execution = process.platform === "win32"
    ? isLegacyWindowsCompatShellEnabled()
      ? "\n- Agent commands run on legacy Windows (Windows 7/8) via PowerShell 2.0+ in explicit approval-gated compatibility mode WITHOUT an OS AppContainer sandbox or WSL2. Keep scripts compatible with PowerShell 2.0 (avoid ::new(), Get-Content -Raw, and Get-Content -Tail). All workspace policy checks and user approval prompts still apply; do not claim OS sandbox isolation."
      : getWindowsAgentSettings().environment === "native"
        ? "\n- Agent commands use native Windows PowerShell in the Codex Windows sandbox. The compatibility tool named bash also runs PowerShell in this environment. Use PowerShell syntax and relative workspace paths; use Get-Location, Get-ChildItem and Get-Content for inspection. Use project-native Windows tools for builds and tests. Use process_start for long-running foreground tasks; a background PID marker does not prove completion because inherited output handles can keep the native session open after the shell exits. The native firewall blocks external connections by default; localhost isolation is not guaranteed. Network approval rules still apply to connections, and strict loopback isolation requires the optional WSL environment. Sandbox setup is a separate user action in desktop settings; do not attempt UAC, change sandbox configuration, or substitute an unrestricted process when execution is unavailable. Report the tool error instead of claiming a command ran."
        : "\n- Agent commands use Linux Bash through WSL 2 in this same workspace. Use relative POSIX paths in commands; file tool paths stay relative to the workspace root. Windows executables and cmd.exe syntax are not the Agent execution environment. If WSL dependencies or isolation are unavailable, report the tool error instead of claiming a command ran."
    : "";
  return `# Workspace Context

- Root: ${workspaceDir}
- Tool paths are relative to this root.
- Capability: ${readOnlyWorkspace ? "read-only inspection" : "read, write, and command execution"}.${execution}`;
}

function buildTodoContext(todoState: string): string {
  return `# Current Todo State

${todoState || "No active todos."}`;
}

function buildActiveConstraints(
  mode: AgentMode,
  readOnlyWorkspace: boolean,
  executionPlan?: ExecutionPlan
): string {
  const readOnlyConstraint = readOnlyWorkspace
    ? "\n- This workspace is read-only for the current turn. Do not modify files, run shell commands, manage teammates, or change persisted tasks."
    : "";
  const modeInstruction = mode === "code"
    ? codeModeInstruction(resolveCodeExecutionContract(executionPlan))
    : MODE_INSTRUCTIONS[mode];
  return `# Active Runtime Constraints

## Interaction Mode: ${mode.toUpperCase()}

- ${modeInstruction}${readOnlyConstraint}`;
}

function buildExecutionPlanContext(plan?: ExecutionPlan): string {
  if (!plan) return "";
  return `# Approved Execution Plan\n\nPlan ID: ${plan.id}\nStatus: ${plan.status}\n\n${JSON.stringify({
    goal: plan.goal,
    files: plan.files,
    steps: plan.steps,
    risks: plan.risks,
    verificationCommands: plan.verificationCommands,
    acceptanceCriteria: plan.acceptanceCriteria,
  }, null, 2)}`;
}

export function buildSystemPrompt(
  workspaceDir: string,
  todoState: string,
  options?: { readOnlyWorkspace?: boolean; mode?: AgentMode; executionPlan?: ExecutionPlan; scopePath?: string; targetPath?: string; activePath?: string; remoteWorkspace?: RemoteWorkspaceTarget }
): string {
  return buildSystemPromptBundle(workspaceDir, todoState, options).text;
}

export interface SystemPromptBundle {
  text: string;
  sources: ContextSourceHint[];
}

export function buildSystemPromptBundle(
  workspaceDir: string,
  todoState: string,
  options?: { readOnlyWorkspace?: boolean; mode?: AgentMode; executionPlan?: ExecutionPlan; scopePath?: string; targetPath?: string; activePath?: string; omitTodo?: boolean; remoteWorkspace?: RemoteWorkspaceTarget }
): SystemPromptBundle {
  const readOnlyWorkspace = Boolean(options?.readOnlyWorkspace);
  const mode = options?.mode || "code";
  const configuredBase = config.systemPrompt.trim() || DEFAULT_BASE_INSTRUCTIONS;
  const parts: Array<{ text: string; source: ContextSourceHint }> = [];
  const add = (text: string, source: ContextSourceHint) => { if (text.trim()) parts.push({ text, source }); };
  add(configuredBase, { kind: "system_instruction", sourceType: "platform_runtime", reason: "Configured agent role and operating instructions", trust: "platform", integrity: "verified_digest" });
  add(buildWorkspaceContext(workspaceDir, readOnlyWorkspace, options?.remoteWorkspace), { kind: "workspace_scope", sourceType: "runtime_workspace", reason: "Effective workspace capability boundary", trust: "platform", integrity: "verified_digest" });
  if (!options?.omitTodo) {
    add(buildTodoContext(todoState), { kind: "todo_state", sourceType: "runtime_todo", reason: "Current run task state", trust: "local_tool_output", integrity: "observed" });
  }
  const instructionScope = options?.scopePath || options?.targetPath || options?.activePath;
  for (const guidance of loadWorkspaceGuidance(workspaceDir, instructionScope)) {
    add(guidance.text, {
      kind: "project_instruction",
      sourceType: "workspace_guidance",
      reason: "Explicitly authorized repository-scoped instruction file",
      path: guidance.path,
      trust: "workspace_instruction",
      integrity: "observed",
      ruleIds: ["authorized_instruction_file"],
    });
  }
  add(loadPersistentContext(workspaceDir), { kind: "persistent_context", sourceType: "workspace_memory_and_skills", reason: "Enabled persistent memory and skill catalog", trust: "workspace_instruction", integrity: "observed" });
  add(buildExecutionPlanContext(options?.executionPlan), { kind: "execution_plan", sourceType: "approved_execution_plan", reason: "User-approved execution constraints", planId: options?.executionPlan?.id, trust: "approved_user_artifact", integrity: "verified_digest" });
  add(buildActiveConstraints(mode, readOnlyWorkspace, options?.executionPlan), { kind: "runtime_constraint", sourceType: "mode_capability", reason: "Server-enforced active interaction constraints", trust: "platform", integrity: "verified_digest" });
  return {
    text: joinSections(parts.map((part) => part.text)),
    sources: parts.map((part) => ({ ...part.source, content: part.text, freshness: "fresh" })),
  };
}
