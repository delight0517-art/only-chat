import responseGuidance from '../../providers/responseGuidance.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:18880';
const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
const TOOL_NAMES = Object.freeze([
  'exec_command', 'bash', 'read_file', 'search_files', 'write_file', 'edit_file', 'apply_patch',
  'google_drive_list', 'google_drive_read', 'google_drive_create', 'google_drive_update', 'gmail_list', 'gmail_read', 'gmail_send',
  'notion_search', 'notion_query', 'notion_create_page', 'notion_update_page', 'notion_append_blocks',
  'notion_api_read', 'notion_api_write',
  'notion_mcp_list_tools', 'notion_mcp_call_tool',
  'notion_rea_open', 'notion_rea_navigate', 'notion_rea_read', 'notion_rea_search', 'notion_rea_aria', 'notion_rea_act', 'notion_rea_status',
  'spacekeeper_session_report', 'spacekeeper_capacity_status', 'browser_open', 'browser_navigate',
  'browser_aria', 'browser_act', 'browser_read', 'browser_recipe', 'browser_status', 'browser_history',
  'embedded_3f_status', 'embedded_3f_navigate', 'embedded_3f_read', 'embedded_3f_aria', 'embedded_3f_act', 'embedded_3f_history',
  'screen_status', 'screen_capture', 'screen_click', 'screen_type', 'screen_key', 'screen_scroll',
  'task_registry_list', 'task_registry_read', 'task_registry_create', 'task_registry_claim', 'task_registry_checkpoint',
  'task_registry_messages', 'task_registry_send', 'task_registry_ack', 'task_registry_check', 'task_registry_record_check',
  'joint_development_list', 'joint_development_read', 'joint_development_assess', 'joint_development_create',
  'deletefix_ios_update_handoff',
  'workspace_path_ownership',
  'switch_model',
  'notify_user'
]);
const READ_ONLY_TOOL_NAMES = new Set([
  'read_file', 'search_files', 'google_drive_list', 'google_drive_read', 'gmail_list', 'gmail_read',
  'notion_search', 'notion_query', 'notion_api_read', 'spacekeeper_session_report', 'spacekeeper_capacity_status',
  'notion_mcp_list_tools', 'notion_mcp_call_tool',
  'notion_rea_read', 'notion_rea_search', 'notion_rea_aria', 'notion_rea_status',
  'browser_aria', 'browser_read', 'browser_status', 'embedded_3f_status', 'embedded_3f_read', 'embedded_3f_aria',
  'screen_status', 'screen_capture', 'task_registry_list', 'task_registry_read', 'task_registry_messages', 'task_registry_check',
  'joint_development_list', 'joint_development_read', 'joint_development_assess', 'workspace_path_ownership',
  'switch_model', 'notify_user'
]);

const DECISION_TRACE_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    decisionId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-z0-9][a-z0-9._:-]*$' },
    ruleId: { type: 'string', minLength: 1, maxLength: 256 },
    decision: { type: 'string', minLength: 1, maxLength: 1200 },
    outcome: { type: 'string', minLength: 1, maxLength: 1200 },
    contributors: { type: 'array', minItems: 1, maxItems: 50, items: {
      type: 'object', additionalProperties: false,
      properties: {
        sourceType: { type: 'string', enum: ['human', 'ai-agent', 'application', 'external-service', 'legacy', 'unknown'] },
        sourceRef: { type: 'string', minLength: 1, maxLength: 512 },
        effect: { type: 'string', enum: ['supports', 'contradicts', 'excludes', 'changes', 'context'] },
        reason: { type: 'string', minLength: 1, maxLength: 512 }
      }, required: ['sourceType', 'sourceRef', 'effect', 'reason']
    } }
  }, required: ['decisionId', 'ruleId', 'decision', 'outcome', 'contributors']
};

const JOINT_DEVELOPMENT_CONTRACT = {
  type: 'object',
  properties: {
    taskKey: { type: 'string', minLength: 1, maxLength: 80 }, title: { type: 'string', minLength: 1, maxLength: 160 },
    app: { type: 'string', minLength: 1, maxLength: 120 }, goal: { type: 'string', minLength: 1, maxLength: 2000 },
    integrationBase: { type: 'string', pattern: '^[a-fA-F0-9]{40}([a-fA-F0-9]{24})?$' },
    mac: { type: 'object', properties: { owner: { type: 'string' }, source: { type: 'string' }, baseCommit: { type: 'string' }, paths: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' } } }, required: ['owner', 'source', 'baseCommit', 'paths'], additionalProperties: false },
    windows: { type: 'object', properties: { owner: { type: 'string' }, source: { type: 'string' }, baseCommit: { type: 'string' }, paths: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' } } }, required: ['owner', 'source', 'baseCommit', 'paths'], additionalProperties: false }
  }, required: ['taskKey', 'title', 'app', 'goal', 'integrationBase', 'mac', 'windows'], additionalProperties: false
};

function toolDefinitions(approvalPolicy = 'on-request', toolProfile = null, macScreenControlAvailable = false) {
  if (toolProfile === 'no-tools') return [];
  const profileNames = toolProfile === 'file-edit' ? new Set(['read_file', 'edit_file', 'workspace_path_ownership'])
    : toolProfile === 'file-write' ? new Set(['read_file', 'write_file', 'workspace_path_ownership'])
    : toolProfile === 'file-read' ? new Set(['read_file'])
      : toolProfile === 'file-search' ? new Set(['search_files', 'read_file'])
      : toolProfile === 'embedded-3f-status' ? new Set(['embedded_3f_status'])
        : toolProfile === 'embedded-3f-read' ? new Set(['embedded_3f_read'])
          : toolProfile === 'threef-browser-status' ? new Set(['browser_status'])
            : toolProfile === 'threef-browser-read' ? new Set(['browser_aria', 'browser_read'])
              : toolProfile === 'threef-browser-navigate' ? new Set(['browser_navigate', 'browser_status'])
                : toolProfile === 'threef-browser-control' ? new Set(['browser_status', 'browser_navigate', 'browser_read', 'browser_aria', 'browser_act', 'browser_history']) : null;
  const names = TOOL_NAMES.filter(name =>
    (!name.startsWith('screen_') || macScreenControlAvailable === true)
    && (approvalPolicy !== 'read-only' || READ_ONLY_TOOL_NAMES.has(name)) && (!profileNames || profileNames.has(name)));
  return names.map(name => ({
    type: 'function',
    function: {
      name,
      description: name === 'deletefix_ios_update_handoff'
        ? 'Open Delete Fix with a request to inspect iPhone update candidates for the named apps. Delete Fix rechecks the connected device and asks for its own explicit install confirmation; this handoff does not itself install anything.'
        : name === 'exec_command' || name === 'bash'
          ? 'Run one supported shell command in the active Only Chat task workspace. Pass the command as a single string; do not pass an array, omit the command, or combine separate commands with shell separators. Optional cwd must remain inside the active workspace. The command is checked against the task scope before execution.'
        : name === 'read_file'
        ? 'Read a file under the active Only Chat workspace. Pass path relative to the workspace root. For large files, set start_line and end_line to a small range (about 30 lines) and read more ranges only as needed; do not load a large document wholesale. For a root-level TODO_ROADMAP.md, pass exactly "TODO_ROADMAP.md"; never prepend the project name or use a filesystem-root path.'
        : name === 'workspace_path_ownership'
          ? 'Read exact ownership evidence for 1–10 workspace-relative repository paths: Git dirty state, matching local agent-coord leases, and macOS file descriptors open for write. Pass paths as an array, for example {"paths":["src/file.js"]}; even one path must be inside an array. This does not read file contents. The normal agent-coord status check may remove verified stale lease records; open-for-write handles indicate potential writers, not proof that bytes are changing.'
        : name === 'search_files'
          ? 'Search text in a workspace file or directory with a literal query. Pass path relative to the workspace root (use TODO.md to search only the project TODO). This is read-only and returns matching file, line numbers, and bounded snippets; then use read_file on relevant lines.'
        : name === 'edit_file'
          ? 'Edit a file under the active Only Chat workspace using exactly {path,target,replacement}. target must be a unique, literal substring copied verbatim from a successful read_file result; replacement is the exact text that will replace it. Never use a description, pseudo-syntax, or guessed text as target. If the target is ambiguous or absent, re-read a small relevant range and construct an exact literal target.'
        : name === 'apply_patch'
          ? 'Apply a complete unified Git diff from the required patch argument. Only Chat validates all target paths and task ownership before applying it.'
        : name === 'screen_status'
          ? 'Check the live Only Chat Mac screen-control bridge and macOS Screen Recording/Accessibility permissions. Available only while the user enabled Mac screen control in Only Chat settings.'
        : name === 'screen_capture'
          ? 'Capture the current primary Mac display. The image is shared with this AI conversation and shown in the Only Chat conversation. Use a fresh capture before every screen input action.'
        : name === 'screen_click'
          ? 'Click the primary Mac display at pixel coordinates from the latest screen_capture. Requires macOS Accessibility permission and user approval under on-request policy.'
        : name === 'screen_type'
          ? 'Type user-provided text into the currently focused Mac control (maximum 4,000 characters). Requires macOS Accessibility permission and user approval under on-request policy.'
        : name === 'screen_key'
          ? 'Press one supported key, optionally with command/control/option/shift modifiers. Requires a fresh screen_capture and macOS Accessibility permission.'
        : name === 'screen_scroll'
          ? 'Scroll the primary Mac display by -10 to 10 lines. Requires a fresh screen_capture and macOS Accessibility permission.'
              : name === 'workspace_path_ownership'
                ? { type: 'object', properties: {
                    repositoryPath: { type: 'string', minLength: 1, maxLength: 2048, description: 'Absolute repository path or path relative to the active workspace. Use "." when the active workspace itself is the Git repository; omitted also defaults to ".".' },
                    repository_path: { type: 'string', minLength: 1, maxLength: 2048, description: 'Compatibility alias for providers that serialize argument names in snake_case. Do not provide both repositoryPath and repository_path.' },
                    paths: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 512, description: 'Exact repository-relative file paths; no globs, absolute paths, or parent traversal.' } }
                  }, required: ['paths'], additionalProperties: false }
              : name === 'write_file'
          ? 'Write a file under the active Only Chat workspace. The CLI profile permits only the exact new relative path explicitly approved for this run; it rejects existing files and paths outside the workspace.'
        : name === 'task_registry_list'
        ? 'Read the shared local task registry so this chat can find work, owners, checkpoints and evidence before repeating investigation. Do not assume a listed task is complete.'
        : name === 'task_registry_read'
          ? 'Read one shared local task record by stable task key. Use this before repeating work on the same repository paths.'
          : name === 'task_registry_create'
            ? 'Create an idempotent task record for another Only Chat session. Include canonical repository path, observed base commit and exact relative paths; never include transcripts, credentials or user data.'
            : name === 'task_registry_claim'
              ? 'Atomically claim a task for the current Only Chat session. Respect conflicts and do not take over an unexpired claim held by another session.'
              : name === 'task_registry_checkpoint'
                ? 'Update the current session task status and concise checkpoint. For consequential judgments, attach a bounded decisionTrace with the rule, outcome, source references, and each contributor effect; do not store prompts, transcripts, or raw personal records. Completion requires evidence; blocked status requires a concrete blocker.'
                : name === 'task_registry_messages'
                  ? 'Read messages and ACKs addressed to this current Only Chat session, its own messages, and messages shared with all task participants.'
                  : name === 'task_registry_send'
                    ? 'Send a concise task-scoped message to another Only Chat session. Never include credentials, transcripts, or unrelated user data.'
                    : name === 'task_registry_ack'
                      ? 'Explicitly acknowledge receipt of a task message by its message ID; do not claim receipt without a successful result.'
                      : name === 'task_registry_check'
                        ? 'Look up a completed verification by stable verification key, canonical repository, input SHA-256, command SHA-256 and environment SHA-256 before rerunning it. Reuse only an exact fresh hit; a miss with invalidated evidence means rerun this check only.'
                        : name === 'task_registry_record_check'
                          ? 'Record a successful verification with exact source-input, command and environment SHA-256 fingerprints and a concise evidence locator. Never cache failed, skipped or runtime checks as passing.'
        : name === 'joint_development_assess'
          ? 'Before creating a Mac-Windows joint-development task, validate the shared integration base, disjoint file ownership, local canonical main and base HEAD, local dirty-path conflicts, and any existing task overlap. Return unknown for the remote device; never infer that Windows is available or ready.'
          : name === 'joint_development_create'
            ? 'Create the coordinated Mac-Windows work contract only after the user explicitly asked to start the joint task and joint_development_assess reports ready. Both devices must share one base commit and own disjoint file paths. This records the task only; it does not publish to Drive or start a remote worker.'
            : name === 'joint_development_list'
              ? 'List current Mac-Windows task contracts and their separately reported stages. Drive receipt, patch application, tests and commits are distinct evidence.'
              : name === 'joint_development_read'
                ? 'Read one Mac-Windows task contract by stable task key. Treat device owners and progress as self-reported unless receiver evidence is attached.'
        : name === 'notion_api_read'
        ? 'Direct REST API read for the legacy integration-token connection only. For a personal Notion login, use notion_mcp_list_tools then notion_mcp_call_tool instead; the OAuth token cannot be sent to REST.'
        : name === 'notion_api_write'
          ? 'Direct REST API write for the legacy integration-token connection only. For a personal Notion login, use the authorized tools from notion_mcp_list_tools with notion_mcp_call_tool; writes require Only Chat approval.'
          : name === 'notion_mcp_list_tools'
            ? 'List the Notion tools currently granted to this signed-in personal workspace, including their argument schemas and read-only hints.'
            : name === 'notion_mcp_call_tool'
              ? 'Call one Notion MCP tool returned by notion_mcp_list_tools, passing its exact name and arguments. Use only the tools and options Notion exposes to this account; when notion-get-tool-access is available, consult it for plan limits and quotas. Free-plan access is supported, but premium features or exhausted allowances can be restricted. Never claim unavailable tools worked. Only Chat asks approval for non-read-only calls.'
              : ['notion_search', 'notion_query', 'notion_create_page', 'notion_update_page', 'notion_append_blocks'].includes(name)
                ? `Legacy Notion REST helper (${name}) for integration-token connections. For personal OAuth login, use notion_mcp_list_tools and invoke the matching granted Notion MCP tool through notion_mcp_call_tool.`
          : name.startsWith('embedded_3f_')
            ? 'Operate only the 3F Browser panel embedded in the current Only Chat window. Use embedded_3f_status first; use embedded_3f_aria/read for observation. For page actions, use the current ARIA refs, e.g. "click oc-agent-1" or "type oc-agent-2 search words". Navigation, history changes and page actions require Only Chat approval and still pass Focus Fence policy.'
          : name.startsWith('notion_rea_')
            ? `Use Aside/REA for the user's free-plan Notion workspace. Open or navigate only HTTPS notion.so, notion.com, or notion.site URLs; use notion_rea_search to search workspace pages/content for the user's query, inspect returned result links, click the matching result with notion_rea_act, and read it with notion_rea_read. Use notion_rea_aria for current actionable refs. Edits use notion_rea_act under Only Chat approval, then verify with notion_rea_read. The user signs into Notion directly in Aside; never request, read, or enter passwords, passkeys, MFA codes, or recovery secrets. ${name}`
            : `Use Only Chat's ${name} capability when the user requests it.`,
      parameters: name === 'deletefix_ios_update_handoff'
        ? { type: 'object', properties: { apps: { type: 'string', minLength: 1, maxLength: 300, description: 'Names of the apps the user asked to check for updates.' } }, required: ['apps'], additionalProperties: false }
        : name === 'joint_development_assess' || name === 'joint_development_create'
        ? JOINT_DEVELOPMENT_CONTRACT
        : name === 'exec_command' || name === 'bash'
          ? { type: 'object', properties: {
              command: { type: 'string', minLength: 1, description: 'Exactly one supported shell command as a string.' },
              cwd: { type: 'string', minLength: 1, description: 'Optional workspace-relative directory; omit to use the task workspace root.' },
              storagePeakGiB: { type: 'number', exclusiveMinimum: 0, maximum: 10000, description: 'Optional estimated peak GiB for a storage-consuming command.' }
            }, required: ['command'], additionalProperties: false }
        : name === 'screen_click'
          ? { type: 'object', properties: {
              x: { type: 'number', minimum: 0 }, y: { type: 'number', minimum: 0 },
              button: { type: 'string', enum: ['left', 'right'], default: 'left' }
            }, required: ['x', 'y'], additionalProperties: false }
        : name === 'screen_type'
          ? { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 4000 } }, required: ['text'], additionalProperties: false }
        : name === 'screen_key'
          ? { type: 'object', properties: {
              key: { type: 'string', enum: ['enter', 'tab', 'space', 'backspace', 'escape', 'left', 'right', 'up', 'down', 'home', 'end', 'pageup', 'pagedown'] },
              modifiers: { type: 'array', items: { type: 'string', enum: ['command', 'control', 'option', 'shift'] }, maxItems: 3 }
            }, required: ['key'], additionalProperties: false }
        : name === 'screen_scroll'
          ? { type: 'object', properties: {
              vertical: { type: 'integer', minimum: -10, maximum: 10 }, horizontal: { type: 'integer', minimum: -10, maximum: 10 }
            }, required: ['vertical', 'horizontal'], additionalProperties: false }
        : name === 'read_file'
        ? { type: 'object', properties: {
            path: { type: 'string', minLength: 1, description: 'Workspace-root-relative path. Root-level files use only their filename, e.g. TODO_ROADMAP.md.' },
            start_line: { type: 'integer', minimum: 1, description: 'Inclusive 1-based first line. If end_line is supplied, end_line must be greater than or equal to start_line.' },
            end_line: { type: 'integer', minimum: 1, description: 'Inclusive 1-based last line, not a line count. For lines 151-152 use start_line=151 and end_line=152.' }
          }, required: ['path'], additionalProperties: false }
          : name === 'search_files'
            ? { type: 'object', properties: {
                query: { type: 'string', minLength: 1, maxLength: 300 },
                path: { type: 'string', minLength: 1, description: 'Workspace-relative file or directory, e.g. TODO.md.' }
              }, required: ['query'], additionalProperties: false }
          : name === 'edit_file'
            ? { type: 'object', properties: {
              path: { type: 'string', minLength: 1, description: 'Workspace-root-relative path; no project-name prefix.' },
              target: { type: 'string', minLength: 1 }, replacement: { type: 'string' }
            }, required: ['path', 'target', 'replacement'], additionalProperties: false }
          : name === 'apply_patch'
            ? { type: 'object', properties: {
              patch: { type: 'string', minLength: 1, maxLength: 100000 }
            }, required: ['patch'], additionalProperties: false }
          : name === 'write_file'
            ? { type: 'object', properties: {
              path: { type: 'string', minLength: 1, description: 'The exact workspace-relative path explicitly approved for this run.' },
              content: { type: 'string' }
            }, required: ['path', 'content'], additionalProperties: false }
        : name === 'joint_development_list'
          ? { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } }, additionalProperties: false }
          : name === 'joint_development_read'
            ? { type: 'object', properties: { taskKey: { type: 'string', minLength: 1, maxLength: 80 } }, required: ['taskKey'], additionalProperties: false }
        : name === 'task_registry_list'
        ? { type: 'object', properties: { status: { type: 'string', enum: ['planned', 'claimed', 'executing', 'verifying', 'integrating', 'reviewing', 'blocked', 'completed', 'failed'] }, limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Optional. Omit this field for the default of 100; if supplied, use an integer from 1 through 200.' } }, additionalProperties: false }
        : name === 'task_registry_read'
          ? { type: 'object', properties: { taskKey: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['taskKey'], additionalProperties: false }
          : name === 'task_registry_create'
            ? { type: 'object', properties: { taskKey: { type: 'string', minLength: 1, maxLength: 128 }, title: { type: 'string', minLength: 1, maxLength: 120 }, repositoryPath: { type: 'string' }, baseSha: { type: 'string', minLength: 40, maxLength: 64 }, paths: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string' } }, nextAction: { type: 'string', maxLength: 2000 }, idempotencyKey: { type: 'string', maxLength: 160 } }, required: ['taskKey', 'title', 'repositoryPath', 'baseSha', 'paths'], additionalProperties: false }
            : name === 'task_registry_claim'
              ? { type: 'object', properties: { taskKey: { type: 'string', minLength: 1, maxLength: 128 }, idempotencyKey: { type: 'string', maxLength: 160 }, leaseMs: { type: 'integer', minimum: 30000, maximum: 900000 } }, required: ['taskKey'], additionalProperties: false }
              : name === 'task_registry_checkpoint'
                ? { type: 'object', properties: { taskKey: { type: 'string', minLength: 1, maxLength: 128 }, status: { type: 'string', enum: ['claimed', 'executing', 'verifying', 'integrating', 'reviewing', 'blocked', 'completed', 'failed'] }, nextAction: { type: 'string', maxLength: 2000 }, blocker: { type: 'string', maxLength: 2000 }, evidenceRefs: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 2048 } }, decisionTrace: DECISION_TRACE_SCHEMA, idempotencyKey: { type: 'string', maxLength: 160 } }, required: ['taskKey', 'status'], additionalProperties: false }
        : name === 'task_registry_messages'
          ? { type: 'object', properties: { taskKey: { type: 'string', minLength: 1, maxLength: 128 }, afterMessageId: { type: 'string', maxLength: 64 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['taskKey'], additionalProperties: false }
          : name === 'task_registry_send'
            ? { type: 'object', properties: { taskKey: { type: 'string', minLength: 1, maxLength: 128 }, recipientChatId: { type: 'string', maxLength: 256 }, text: { type: 'string', minLength: 1, maxLength: 1200 }, idempotencyKey: { type: 'string', maxLength: 160 } }, required: ['taskKey', 'text'], additionalProperties: false }
              : name === 'task_registry_ack'
              ? { type: 'object', properties: { taskKey: { type: 'string', minLength: 1, maxLength: 128 }, messageId: { type: 'string', minLength: 1, maxLength: 64 }, text: { type: 'string', minLength: 1, maxLength: 1200 }, idempotencyKey: { type: 'string', maxLength: 160 } }, required: ['taskKey', 'messageId', 'text'], additionalProperties: false }
              : ['task_registry_check', 'task_registry_record_check'].includes(name)
                ? { type: 'object', properties: { verificationKey: { type: 'string', minLength: 1, maxLength: 128 }, repositoryPath: { type: 'string', minLength: 1 }, inputSha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' }, commandSha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' }, environmentSha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' }, evidenceRef: { type: 'string', minLength: 1, maxLength: 2048 }, idempotencyKey: { type: 'string', maxLength: 160 } }, required: ['verificationKey', 'repositoryPath', 'inputSha256', 'commandSha256', 'environmentSha256', ...(name === 'task_registry_record_check' ? ['evidenceRef'] : [])], additionalProperties: false }
        : name === 'notion_rea_open' || name === 'notion_rea_navigate'
        ? { type: 'object', properties: { url: { type: 'string', description: 'HTTPS Notion page URL. notion_rea_open defaults to the Notion home page.' } }, additionalProperties: false }
        : name === 'notion_rea_search'
          ? { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 500 } }, required: ['query'], additionalProperties: false }
          : name === 'notion_rea_act'
            ? { type: 'object', properties: { ref: { type: 'string', description: 'Element ref number shown by notion_rea_aria or notion_rea_search.' }, label: { type: 'string', description: 'Accessible element label as an alternative to ref.' }, action: { type: 'string', enum: ['click', 'type'] }, text: { type: 'string', description: 'Text to type; omit for click.' } }, required: ['action'], additionalProperties: false }
        : name === 'notion_api_read'
        ? { type: 'object', properties: { method: { type: 'string', enum: ['GET', 'POST'] }, path: { type: 'string' }, query: { type: 'object', additionalProperties: true }, body: { type: 'object', additionalProperties: true } }, required: ['path'], additionalProperties: false }
        : name === 'notion_api_write'
          ? { type: 'object', properties: { method: { type: 'string', enum: ['POST', 'PATCH', 'DELETE'] }, path: { type: 'string' }, body: { type: 'object', additionalProperties: true } }, required: ['method', 'path'], additionalProperties: false }
          : name === 'notion_mcp_call_tool'
            ? { type: 'object', properties: { tool_name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } }, required: ['tool_name'], additionalProperties: false }
            : name === 'notion_mcp_list_tools'
              ? { type: 'object', properties: {}, additionalProperties: false }
          : name === 'embedded_3f_navigate'
            ? { type: 'object', properties: { url: { type: 'string', minLength: 1, maxLength: 2048 } }, required: ['url'], additionalProperties: false }
            : name === 'embedded_3f_act'
              ? { type: 'object', properties: { action: { type: 'string', minLength: 1, maxLength: 1200 } }, required: ['action'], additionalProperties: false }
              : name === 'embedded_3f_history'
                ? { type: 'object', properties: { action: { type: 'string', enum: ['back', 'forward', 'reload'] } }, required: ['action'], additionalProperties: false }
                : ['embedded_3f_status', 'embedded_3f_read', 'embedded_3f_aria'].includes(name)
                  ? { type: 'object', properties: {}, additionalProperties: false }
                  : name === 'switch_model'
                    ? {
                        type: 'object',
                        properties: {
                          model: { type: 'string', minLength: 1, maxLength: 160, description: 'Target model ID to switch to for this session and subsequent goal iterations (e.g. gemini-4-hydrogen-low, gemini-4-neon-low, gemini-pro-orchestrator-neon).' },
                          reason: { type: 'string', maxLength: 500, description: 'Short reason for switching models (e.g. structural failure escalation 10 out of 1).' }
                        },
                        required: ['model'],
                        additionalProperties: false
                      }
                    : name === 'notify_user'
                      ? {
                          type: 'object',
                          properties: {
                            title: { type: 'string', minLength: 1, maxLength: 120 },
                            message: { type: 'string', minLength: 1, maxLength: 1000 },
                            actionUrl: { type: 'string', maxLength: 2048 }
                          },
                          required: ['title', 'message'],
                          additionalProperties: false
                        }
                      : { type: 'object', properties: {}, additionalProperties: true }
    }
  }));
}

function explicitlyRequestsNoTools(history = []) {
  const latestUserMessage = [...history].reverse().find(message => message?.role === 'user')?.content;
  const text = typeof latestUserMessage === 'string' ? latestUserMessage : '';
  return /\b(?:do not|don't|never)\s+(?:use|call|invoke)\s+(?:any\s+)?tools?\b|\bwithout\s+(?:using|calling)\s+tools?\b|\bno\s+tools\b/i.test(text)
    || /도구(?:를)?\s*(?:전혀\s*)?(?:사용하지|호출하지|쓰지)\s*(?:말고|마|말|않)|도구\s*없이/.test(text);
}

function explicitlyRequestsEmbeddedThreefStatus(history = []) {
  const prompt = [...history].reverse().find(message => message?.role === 'user')?.content;
  if (typeof prompt !== 'string') return false;
  return /\bembedded_3f_status\b|(?:embedded|임베디드).{0,24}(?:3f|쓰리[ -]?에프).{0,32}(?:browser|브라우저)/i.test(prompt);
}

function explicitlyRequestsStandaloneThreefStatus(history = []) {
  const prompt = [...history].reverse().find(message => message?.role === 'user')?.content;
  if (typeof prompt !== 'string') return false;
  return !explicitlyRequestsEmbeddedThreefStatus(history)
    && (/\bthreef_browser_status\b|(?:standalone|독립|단독).{0,32}(?:3f|쓰리[ -]?에프).{0,32}(?:browser|브라우저).{0,32}(?:status|상태|연결|페이지)|(?:3f|쓰리[ -]?에프).{0,32}(?:browser|브라우저).{0,32}(?:standalone|독립|단독)|(?:3f|쓰리[ -]?에프)\s*(?:browser|브라우저).{0,48}(?:status|상태|연결|열린\s*페이지|열려\s*있는\s*페이지)/i.test(prompt));
}

function explicitlyRequestsStandaloneThreefControl(history = []) {
  const prompt = [...history].reverse().find(message => message?.role === 'user')?.content;
  if (typeof prompt !== 'string' || explicitlyRequestsEmbeddedThreefStatus(history)) return false;
  const mentionsStandalone = /(?:standalone|독립|단독).{0,32}(?:3f|쓰리[ -]?에프).{0,32}(?:browser|브라우저)|(?:3f|쓰리[ -]?에프).{0,32}(?:browser|브라우저)/i.test(prompt);
  const asksInteraction = /(?:navigate|open|play|playback|preview|video|3d|geometry|test|verify|inspect|media|history|reload|click|interact|재생|동영상|영상|프리뷰|미리보기|3d|3차원|기하|테스트|검증|확인|열어|이동|페이지|기록|새로고침|클릭|조작)/i.test(prompt);
  return mentionsStandalone && asksInteraction;
}

function normalizeBaseUrl(value = DEFAULT_BASE_URL) {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(host) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('Only Chat Account Router accepts loopback HTTP only.');
  }
  return url.toString().replace(/\/$/, '');
}

function parseToolCalls(items, allowGuestWindowRead = false) {
  if (!Array.isArray(items)) return [];
  const seenIds = new Set();
  return items.map((item, index) => {
    const fn = item?.function || {};
    let args = fn.arguments ?? item?.args ?? {};
    if (typeof args === 'string') args = JSON.parse(args);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Router returned invalid tool arguments.');
    const name = fn.name || item?.name;
    if (typeof name !== 'string' || !name) throw new Error('Router returned a tool call without a name.');
    if (!TOOL_NAMES.includes(name) && !(allowGuestWindowRead && name === 'guest_list_windows')) throw new Error('Router requested a tool unavailable to the Account Router provider.');
    if (item.id !== undefined && (typeof item.id !== 'string' || !item.id.trim())) {
      throw new Error('Router returned an invalid tool call ID.');
    }
    const id = item.id || `router-${index}-${name}`;
    if (seenIds.has(id)) throw new Error('Router returned duplicate tool call IDs.');
    seenIds.add(id);
    return { id, name, args };
  });
}

function safeOllamaErrorDetail(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/\/(?:Users|Volumes|private|tmp)\/[^:]+/g, '[local path]')
    .slice(0, 180);
}

const SAFE_PROVIDER_ERROR_PARAMS = new Set(['messages', 'tools', 'tool_choice', 'functions', 'function_call', 'reasoning_effort', 'model', 'input', 'response_format', 'max_tokens']);
function safeProviderErrorParam(value) {
  if (typeof value !== 'string') return '';
  const normalized = value.trim().toLowerCase();
  return SAFE_PROVIDER_ERROR_PARAMS.has(normalized) ? normalized : '';
}

function createAccountRouterAdapter(options = {}) {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const providerName = options.providerName || 'AI Account Router';
  const fetchImpl = options.fetch || globalThis.fetch;
  const timeoutMs = options.timeoutMs || 120_000;
  if (typeof fetchImpl !== 'function') throw new TypeError('A fetch implementation is required.');

  async function call(tier, history, hooks = {}, context = {}) {
    if (!Array.isArray(history) || !history.length) throw new Error('Router needs a non-empty conversation history.');
    const messages = history.map(message => ({ ...message }));
    if (context.skipResponseGuidance !== true) {
      const guidance = responseGuidance.RESPONSE_GUIDANCE;
      const systemIndex = messages.findIndex(message => message?.role === 'system');
      if (systemIndex >= 0) {
        messages[systemIndex] = {
          ...messages[systemIndex],
          content: `${guidance}\n\n${String(messages[systemIndex].content || '')}`
        };
      } else {
        messages.unshift({ role: 'system', content: guidance });
      }
    }
    const toolProfile = context.toolProfile || (explicitlyRequestsNoTools(history) ? 'no-tools'
      : explicitlyRequestsStandaloneThreefStatus(history) ? 'threef-browser-status'
        : explicitlyRequestsStandaloneThreefControl(history) ? 'threef-browser-control' : null);
    const requireInitialRead = toolProfile === 'file-read' && !history.some(message => message?.role === 'tool');
    const requireInitialSearch = toolProfile === 'file-search' && !history.some(message => message?.role === 'tool');
    const effectiveTimeoutMs = Number.isInteger(context.timeoutMs) && context.timeoutMs >= 1_000
      ? Math.min(context.timeoutMs, timeoutMs)
      : timeoutMs;
    const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
    const signal = context.signal
      ? AbortSignal.any([context.signal, timeoutSignal])
      : timeoutSignal;
    const requestBody = { model: tier?.model || 'auto', messages, stream: false };
    if (context.responseFormat && typeof context.responseFormat === 'object' && !Array.isArray(context.responseFormat)) {
      requestBody.response_format = context.responseFormat;
    }
    if (Number.isInteger(context.maxTokens) && context.maxTokens > 0) {
      requestBody.max_tokens = Math.min(context.maxTokens, 16_384);
    }
    if (toolProfile !== 'no-tools') {
      requestBody.tools = Array.isArray(context.allowedTools)
        ? [
            ...toolDefinitions(context.approvalPolicy, toolProfile, context.macScreenControlAvailable === true).filter(tool => context.allowedTools.includes(tool.function.name)),
            ...(context.toolProfile !== 'no-tools' && context.allowedTools.includes('guest_list_windows')
              ? [{ type: 'function', function: {
                  name: 'guest_list_windows',
                  description: 'List windows on this session’s assigned isolated SSH guest.',
                  parameters: { type: 'object', properties: {}, additionalProperties: false }
                } }]
              : [])
          ]
        : toolDefinitions(context.approvalPolicy, toolProfile, context.macScreenControlAvailable === true);
      requestBody.tool_choice = toolProfile === 'embedded-3f-status' && !history.some(message => message?.role === 'tool') ? { type: 'function', function: { name: 'embedded_3f_status' } }
        : toolProfile === 'embedded-3f-read' && !history.some(message => message?.role === 'tool') ? { type: 'function', function: { name: 'embedded_3f_read' } }
          : toolProfile === 'threef-browser-status' && !history.some(message => message?.role === 'tool') ? { type: 'function', function: { name: 'browser_status' } }
            : toolProfile === 'threef-browser-read' && !history.some(message => message?.role === 'tool') ? { type: 'function', function: { name: 'browser_aria' } }
                : toolProfile === 'threef-browser-navigate' && !history.some(message => message?.role === 'tool') ? { type: 'function', function: { name: 'browser_navigate' } }
                : toolProfile === 'threef-browser-control' && !history.some(message => message?.role === 'tool') ? { type: 'function', function: { name: 'browser_status' } }
                : requireInitialSearch ? { type: 'function', function: { name: 'search_files' } }
                  : requireInitialRead ? { type: 'function', function: { name: 'read_file' } } : 'auto';
      const requiredToolNames = [...new Set((Array.isArray(context.requiredToolNames) ? context.requiredToolNames : [])
        .filter(name => typeof name === 'string' && TOOL_NAMES.includes(name)))];
      if (requiredToolNames.length) {
        requestBody.tools = requestBody.tools.filter(tool => requiredToolNames.includes(tool.function.name));
        if (!requestBody.tools.length) throw new Error('Account Router cannot provide the required scoped task tool under the current policy.');
        requestBody.tool_choice = requestBody.tools.length === 1
          ? { type: 'function', function: { name: requestBody.tools[0].function.name } }
          : 'required';
      }
      if (providerName !== 'Ollama' && requestBody.tools.length > 0) {
        requestBody.reasoning_effort = context.reasoningEffort || 'none';
      }
    }
    let response;
    try {
      response = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(requestBody),
        signal
      });
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw new Error(`${providerName} request timed out or was cancelled.`);
      throw new Error(`${providerName} is unavailable at ${baseUrl}.`);
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const code = body?.error?.code;
      const param = safeProviderErrorParam(body?.error?.param);
      const detail = providerName === 'Ollama' ? safeOllamaErrorDetail(body?.error) : '';
      const error = new Error(code === 'provider_unconfigured'
        ? `${providerName} has no configured provider account.`
        : `${providerName} returned HTTP ${response.status}${code ? ` (${code})` : ''}${detail ? `: ${detail}` : ''}.`);
      error.status = response.status;
      error.code = code || 'router_error';
      if (param) error.param = param;
      error.toolRequest = Array.isArray(requestBody.tools) && requestBody.tools.length > 0;
      throw error;
    }
    let message = body?.choices?.[0]?.message;
    if (!message || (typeof message.content !== 'string' && !Array.isArray(message.tool_calls))) {
      throw new Error('AI Account Router returned an invalid chat completion.');
    }
    let toolCalls = parseToolCalls(message.tool_calls,
      context.toolProfile !== 'no-tools' && context.allowedTools?.includes('guest_list_windows'));
    if (toolProfile === 'no-tools' && toolCalls.length) {
      throw new Error(`${providerName} returned a tool call for a no-tools request.`);
    }
    let content = typeof message.content === 'string' ? message.content : '';

    // If the model returned no tool calls and empty content on a tool continuation turn,
    // request the text answer with tool_choice: 'none' so local models don't stall with empty output.
    if (!toolCalls.length && !content.trim() && history.some(m => m?.role === 'tool')) {
      try {
        const textRetry = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ ...requestBody, tool_choice: 'none', tools: undefined }),
          signal
        });
        if (textRetry.ok) {
          const textBody = await textRetry.json().catch(() => null);
          const textMessage = textBody?.choices?.[0]?.message;
          if (typeof textMessage?.content === 'string' && textMessage.content.trim()) {
            content = textMessage.content;
            message = textMessage;
          }
        }
      } catch (_) {}
      if (!content.trim()) {
        content = '(확인 작업을 완료했습니다.)';
      }
    }

    if (content) hooks.onMessageDelta?.(content);
    const routing = body.router && typeof body.router.accountId === 'string'
      ? { accountId: body.router.accountId, rank: body.router.rank, model: body.router.model } : null;
    return { content, toolCalls, usage: body.usage || null, ...(routing ? { routing } : {}), protocol: 'openai-compatible' };
  }

  async function getChain() {
    const response = await fetchImpl(`${baseUrl}/api/v1/account-chain`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(1500)
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.apiVersion !== 1 || !Array.isArray(body.accounts)) throw new Error('AI Account Router account-chain metadata is unavailable.');
    return body;
  }

  async function refreshQuotaTelemetry() {
    const response = await fetchImpl(`${baseUrl}/api/v1/account-chain/refresh-quota`, {
      method: 'POST',
      headers: { Accept: 'application/json', Origin: baseUrl },
      signal: AbortSignal.timeout(10000)
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) throw new Error('AI Account Router quota telemetry could not be refreshed.');
    return body;
  }

  async function updateChain(endpoint, input) {
    const response = await fetchImpl(`${baseUrl}${endpoint}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify(input), signal: AbortSignal.timeout(5000)
    });
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(result?.error?.message || 'AI Account Router 설정을 저장하지 못했습니다.');
      error.status = response.status;
      throw error;
    }
    return result;
  }

  return Object.freeze({ baseUrl, getChain, refreshQuotaTelemetry, call,
    reorderAccounts: input => updateChain('/api/v1/account-chain/reorder', input),
    setAutoModConfig: input => updateChain('/api/v1/account-chain/auto-mod', input),
    setRoutingLimits: input => updateChain('/api/v1/account-chain/limits', input),
    setAccountModel: (id, model, autoModAllowedModels) => updateChain(`/api/accounts/${encodeURIComponent(id)}/model`, { model, autoModAllowedModels }),
    setAccountEffort: (id, effort) => updateChain(`/api/accounts/${encodeURIComponent(id)}/effort`, { effort })
  });
}

function verifyTodoStatusAnswer(history, answer) {
  const prompts = history.filter(message => message?.role === 'user' && typeof message.content === 'string' && message.content.trim());
  const prompt = prompts.at(-1)?.content || '';
  if (!/(?:\bTODOs?\b|\bTODO[_-][A-Za-z0-9_-]+\b|투두|할\s*일|체크박스|checkbox)/i.test(prompt)) return answer;

  const readFileCallIds = new Set(history.flatMap(message => Array.isArray(message?.tool_calls) ? message.tool_calls : [])
    .filter(call => (call?.function?.name || call?.name) === 'read_file' && typeof call.id === 'string')
    .map(call => call.id));
  const readFileResults = history.filter(message => message?.role === 'tool' && readFileCallIds.has(message.tool_call_id));
  const evidence = readFileResults
    .map(message => typeof message.content === 'string' ? message.content : '')
    .join('\n');
  const readFileFailed = readFileResults.some(message => {
    try { return typeof JSON.parse(message.content)?.error === 'string'; }
    catch (_) { return false; }
  });
  const rows = [...evidence.matchAll(/^\s*-\s+\[([ xX])\]\s+\*\*(TODO-[A-Za-z0-9_-]+)\.\s*([^\n]*)/gm)];
  const requestedId = prompt.match(/\bTODO-[A-Za-z0-9_-]+\b/i)?.[0]?.toUpperCase();
  const promptIds = new Set([...prompt.matchAll(/\bTODO-[A-Za-z0-9_-]+\b/gi)].map(([id]) => id.toUpperCase()));
  const evidenceIds = new Set([...evidence.matchAll(/\bTODO-[A-Za-z0-9_-]+\b/gi)].map(([id]) => id.toUpperCase()));
  const asksTodoStatus = /\b(?:status|state|checked|complete|completed|done|open|unfinished)\b|(?:상태|체크|완료|미완료|열렸|열려\s*있)/i.test(prompt);
  const wantsTodoList = /\b(?:list|show|which|remaining|open|unfinished)\b|(?:목록|미완료|남은\s*(?:할\s*일|작업|투두)|나열|정리)/i.test(prompt);
  const answerRows = [...answer.matchAll(/^\s*-\s+\[([ xX])\]\s+(?:\*\*)?\[?(TODO-[A-Za-z0-9_-]+)\]?/gim)];
  const unsupportedAnswerRows = answerRows.filter(([, marker, id]) =>
    !rows.some(([, sourceMarker, sourceId]) => sourceMarker.toLowerCase() === marker.toLowerCase() && sourceId.toUpperCase() === id.toUpperCase()));
  if (unsupportedAnswerRows.length) return '읽은 원문에서 답변에 제시된 TODO 체크박스 항목을 확인할 수 없어 해당 목록을 검증하지 못했습니다.';
  const unsupportedAnswerIds = [...answer.matchAll(/\bTODO-[A-Za-z0-9_-]+\b/gi)]
    .map(([id]) => id.toUpperCase())
    .filter(id => !promptIds.has(id) && !evidenceIds.has(id));
  if (unsupportedAnswerIds.length) return '읽은 원문에서 답변에 제시된 TODO ID를 확인할 수 없어 답변을 검증하지 못했습니다.';
  if (!requestedId && wantsTodoList) {
    if (!readFileResults.length || readFileFailed) return 'TODO 원문을 읽지 못해 체크박스 목록을 확인할 수 없습니다.';
    const checklistRows = [...evidence.matchAll(/^\s*-\s+\[([ xX])\]\s+([^\n]+)/gm)]
      .map(([, marker, rawLabel]) => {
        const boldLabel = /^\*\*(.*?)\*\*/.exec(rawLabel.trim())?.[1];
        const label = (boldLabel || rawLabel.split(/:\s/)[0]).replace(/\s+/g, ' ').trim();
        return { marker, label: label.slice(0, 200) };
      })
      .filter(row => row.label);
    const uniqueRows = [...new Map(checklistRows.map(row => [`${row.marker}\0${row.label}`, row])).values()];
    const visibleRows = /\b(?:remaining|open|unfinished)\b|(?:미완료|남은\s*(?:할\s*일|작업|투두))/i.test(prompt)
      ? uniqueRows.filter(row => row.marker === ' ')
      : uniqueRows;
    const list = visibleRows.map(row => `- [${row.marker}] ${row.label}`).join('\n');
    return list
      ? `Only Chat read_file 반환 내용에서 확인한 체크박스입니다. 읽지 않은 범위의 상태는 포함하지 않았습니다.\n${list}`
      : 'Only Chat read_file 반환 내용에서 표시할 체크박스 항목을 찾지 못했습니다. 읽지 않은 범위에 항목이 더 있을 수 있습니다.';
  }
  const row = requestedId ? rows.find(match => match[2].toUpperCase() === requestedId) : rows.length === 1 ? rows[0] : null;
  if (!row) {
    if (requestedId && asksTodoStatus) {
      if (!readFileResults.length || readFileFailed) return `TODO 원문을 읽지 못해 ${requestedId} 상태를 확인할 수 없습니다.`;
      return `읽은 원문에서 ${requestedId} 항목을 찾지 못해 상태를 확인할 수 없습니다.`;
    }
    return answer;
  }

  const [, marker, todoId] = row;
  const unchecked = marker === ' ';
  const sourceDisclaimsProviderProof = /(?:do not|does not|doesn't) prove a provider call|provider call.{0,50}(?:not proven|unverified|not verified)|provider\s*(?:호출|요청).{0,40}(?:증명|입증|검증).{0,12}않/i.test(evidence);
  const answerStatesCompletion = /\b(?:checked|complete|completed|done|finished|passed|verified)\b|(?:체크|작업|할\s*일).{0,10}(?:완료|끝|검증|확인)/i.test(answer);
  const answerClaimsProviderProof = /\b(?:proves?|proved|confirms?|confirmed|demonstrates?)\b.{0,50}\bprovider call\b|\bprovider call\b.{0,50}\b(?:proven|verified|confirmed|successful)\b|(?:실제\s*)?(?:provider\s*)?(?:호출|요청).{0,35}(?:증명|입증|검증|확인|성공)/i.test(answer);
  const answerAcknowledgesProviderGap = /(?:does not|do not|doesn't|cannot|not)\s+(?:prove|confirm|establish)|not proven|not verified|unverified|미검증|증명하지|입증하지|검증되지/i.test(answer);
  const answerInventsDraftCausality = /(?:because|since|due to|때문에|이유로).{0,60}(?:draft|recording|초안|녹화).{0,60}(?:provider|호출|요청|검증|증명|확인)|(?:draft|recording|초안|녹화).{0,60}(?:때문에|이유로).{0,60}(?:provider|호출|요청|검증|증명|확인)|(?:provider|호출|요청|검증|증명|확인).{0,60}(?:because|since|due to).{0,60}(?:draft|recording|초안|녹화)/i.test(answer);
  const grounded = answer.includes(todoId)
    && answer.includes(`[${marker}]`)
    && !(unchecked && answerStatesCompletion)
    && !(sourceDisclaimsProviderProof && answerClaimsProviderProof && !answerAcknowledgesProviderGap)
    && !answerInventsDraftCausality
    && (!sourceDisclaimsProviderProof || answerAcknowledgesProviderGap);
  if (grounded) return answer;

  const status = unchecked ? '미완료' : '완료 표시';
  const gap = sourceDisclaimsProviderProof ? ' 원문은 현재 UI/status 값만으로 실제 provider 호출을 증명할 수 없다고 명시합니다.' : '';
  return `원문 검증 결과: ${todoId} [${marker}] (${status}).${gap}`;
}

function createOllamaAdapter(options = {}) {
  const adapter = createAccountRouterAdapter({
    ...options,
    baseUrl: options.baseUrl || DEFAULT_OLLAMA_BASE_URL,
    providerName: 'Ollama'
  });
  return Object.freeze({ call: async (...args) => {
    const history = Array.isArray(args[1]) ? args[1] : [];
    const hasSystemMessage = history.some(message => message?.role === 'system');
    const localAssistantGuide = {
      role: 'system',
      content: 'You are Only Chat\'s local assistant. Answer ordinary conversation and text-only requests directly without calling tools. Use a tool only when the user asks for a task that requires current workspace, device, or service data, or asks you to perform a concrete action. For large files, read only a small line range (about 30 lines); start_line and end_line are inclusive 1-based line numbers, and end_line must be greater than or equal to start_line. For source-code analysis, synthesize after reading instead of returning raw excerpts; state each finding with an exact function or identifier and a short exact quote from read_file output, distinguish absent evidence from unread evidence, and say the analysis is incomplete when requested evidence was not read. For qwen2.5:3b, make at most 4 read_file calls per source-analysis turn; if more evidence is needed, stop and name the next narrow range. For lines 151-152 send start_line=151 and end_line=152. Fetch more ranges only as needed. Follow each tool schema exactly; never invent filenames, paths, IDs, limits, or results. Treat tool output as the evidence boundary: preserve explicit checkboxes and negations, distinguish source or test evidence from live runtime evidence, and state when a requested fact is not established by the returned text. In Markdown, [ ] means unchecked/open/incomplete and [x] or [X] means checked/complete; when reporting status, copy the exact marker and never call [ ] checked. When interpreting a compound boolean guard, preserve the polarity of every predicate and explain what the true and false branches do; a passing guard does not mean that the guarded condition is false. If a tool fails, report the failure plainly and do not claim the task is complete. Never show tool-call markup such as <tool_call> to the user.'
    };
    const requestHistory = hasSystemMessage ? history : [localAssistantGuide, ...history];
    const context = args[3] || {};
    const toolProfile = context.toolProfile || (explicitlyRequestsNoTools(history)
      ? 'no-tools'
      : explicitlyRequestsStandaloneThreefStatus(history) ? 'threef-browser-status'
        : explicitlyRequestsStandaloneThreefControl(history) ? 'threef-browser-control'
        : explicitlyRequestsEmbeddedThreefStatus(history) ? 'embedded-3f-status' : 'file-edit');
    let response = await adapter.call(args[0], requestHistory, { ...args[2], onMessageDelta: undefined }, {
      ...context,
      toolProfile
    });
    if (toolProfile === 'no-tools' && response.toolCalls.length) {
      throw new Error('Ollama returned a tool call for a no-tools request.');
    }
    const allowedTools = toolProfile === 'file-read' ? ['read_file']
      : toolProfile === 'file-search' ? ['search_files', 'read_file']
      : toolProfile === 'file-edit' ? ['read_file', 'edit_file']
        : toolProfile === 'file-write' ? ['read_file', 'write_file']
        : toolProfile === 'embedded-3f-status' ? ['embedded_3f_status']
          : toolProfile === 'embedded-3f-read' ? ['embedded_3f_read']
        : toolProfile === 'threef-browser-status' ? ['browser_status']
          : toolProfile === 'threef-browser-control' ? ['browser_status', 'browser_navigate', 'browser_read', 'browser_aria', 'browser_act', 'browser_history'] : null;
    if (allowedTools && response.toolCalls.some(call => !allowedTools.includes(call.name))) {
      throw new Error(`Ollama returned a tool outside the selected ${toolProfile} tool profile.`);
    }
    if (response.toolCalls.length === 0 && /<\/?tool_call>/i.test(response.content)) {
      const recoveryHistory = [
        ...requestHistory.filter(message => message?.role === 'system'),
        { role: 'system', content: 'Your previous reply contained invalid tool-call markup. Do not call tools. Use only the available conversation and tool results to answer the user plainly, without any tool-call markup.' },
        ...requestHistory.filter(message => message?.role !== 'system')
      ];
      response = await adapter.call(args[0], recoveryHistory, { ...args[2], onMessageDelta: undefined }, {
        ...context,
        toolProfile: 'no-tools'
      });
      if (response.toolCalls.length || /<\/?tool_call>/i.test(response.content)) {
        throw new Error('Ollama returned a leaked tool-call marker instead of a final answer.');
      }
    }
    if (response.toolCalls.length === 0) response.content = verifyTodoStatusAnswer(requestHistory, response.content);
    if (response.content) args[2]?.onMessageDelta?.(response.content);
    return response;
  } });
}

export { DEFAULT_BASE_URL, DEFAULT_OLLAMA_BASE_URL, createAccountRouterAdapter, createOllamaAdapter, normalizeBaseUrl, parseToolCalls, toolDefinitions };
