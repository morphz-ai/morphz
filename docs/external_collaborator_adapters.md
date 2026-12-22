# External Collaborator Adapters (`custom`)

Morphz lets you bind individual collaborators to out-of-repo executables through a local Host configuration file (`collaborator-adapters.json`), reusing the existing `OutboundDriverAdapter` and `CollaboratorInvoker` pipeline without modifying the core database schema or adding separate UI sending flows.

## Configuration File Location

The Host resolves the configuration file on demand (and hot-reloads automatically when `mtimeMs` or `size` changes, with zero background polling) using this precedence:

1. `MORPHZ_COLLABORATOR_ADAPTERS_FILE` environment variable (must be an absolute path).
2. `<dataDir>/collaborator-adapters.json` (in the Desktop or Service Host data directory).

## Schema (`version: 1`)

```json
{
  "version": 1,
  "adapters": {
    "example-cli": {
      "displayName": "Example Partner CLI",
      "command": "/absolute/path/to/example-adapter",
      "args": ["--mode", "{{permissionMode}}", "--cwd", "{{cwd}}"],
      "resumeArgs": [
        "--resume",
        "{{resumeSessionId}}",
        "--mode",
        "{{permissionMode}}",
        "--cwd",
        "{{cwd}}"
      ],
      "extraDirArg": "--add-dir",
      "promptTransport": "stdin",
      "outputFormat": "morphz-jsonl",
      "permissionFlagMap": {
        "readonly": "plan",
        "workspace-write": "edit",
        "full-access": "full"
      },
      "env": {
        "EXAMPLE_PROFILE": "default"
      }
    }
  },
  "bindings": {
    "col_example_partner_id": "example-cli"
  }
}
```

### Fields

- `adapters.<adapterId>` (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, max 50):
  - `displayName` (optional): Safe display name shown by host tooling (`collaborators.list`).
  - `command` (required): Absolute path to an existing executable regular file (symlinks are resolved via `realpath`). Invoked directly with `spawn(command, args)` (`shell: false`).
  - `args` (optional, default `[]`): Argv array for fresh invocations.
  - `resumeArgs` (optional): Argv array used when `resumeSessionId` is provided. If omitted and `args` does not contain `{{resumeSessionId}}`, resuming fails closed instead of silently starting a new session.
  - `extraDirArg` (optional): Single CLI flag expanded as `[extraDirArg, dir]` for each extra authorized directory.
  - `promptTransport` (`"stdin" | "arg"`, default `"stdin"`): Delivers the prompt via `stdin` (recommended) or appends it as an argv element if `{{prompt}}` was not already substituted.
  - `outputFormat` (`"morphz-jsonl" | "text"`, default `"morphz-jsonl"`).
  - `permissionFlagMap` (optional): Maps `readonly`, `workspace-write`, and `full-access` to adapter-specific flag values.
  - `env` (optional): Extra environment variables (max 64). Loader-hijacking variables such as `NODE_OPTIONS`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH`, `DYLD_FRAMEWORK_PATH`, `ELECTRON_RUN_AS_NODE`, `IFS`, `BASH_ENV`, `ENV`, and `PROMPT_COMMAND` are rejected.
- `bindings.<collaboratorId>`: Explicitly maps a collaborator ID to one defined `adapterId`. There is no wildcard/default binding.

### Supported Argv Placeholders

Only explicit placeholders are substituted inside individual argv elements (unknown `{{...}}` placeholders are rejected at config load time):

- `{{prompt}}`
- `{{cwd}}`
- `{{permissionMode}}`
- `{{resumeSessionId}}`
- `{{collaboratorId}}`
- `{{invocationId}}`
- `{{conversationId}}`

## Output Formats

### `morphz-jsonl` (recommended)

Emit one JSON object per line on `stdout`:

- `{"type":"session","session_id":"..."}` (also accepts `external_session_id` / `thread_id`)
- `{"type":"progress","text":"..."}`
- `{"type":"message","text":"..."}`
- `{"type":"result","text":"...","session_id":"..."}` (also accepts `result` / `output`)
- `{"type":"result","is_error":true,"error":"..."}` or `{"type":"error","message":"..."}` (marks the invocation `failed` even if the process exits with code `0`)

Non-JSON lines are retained as fallback output text.

### `text`

Plain `stdout` lines are collected as the final output, and the latest non-empty trimmed line updates progress text.

## Binding and Using in Morphz

1. Add the adapter and explicit `bindings.<collaboratorId>` entry in `collaborator-adapters.json`.
2. In **Collaborators → Settings → Driver**, select **External adapter (custom)** and ensure outbound invocation is enabled.
3. Send messages directly from the collaborator's native conversation composer, or mention `@<PartnerName>` from any collaborator room. Session history remembers emitted `session_id` values automatically for resume.

## Security & Fail-Closed Guarantees

- No core database schema changes: reuses `outbound_driver = 'custom'` and `collaborator_invocations.driver = 'custom'`.
- Process-isolated: no third-party JS/TS is imported into the Host/Electron process.
- Fail-closed: missing/invalid config, unbound collaborator ID, unknown adapter ID, missing/non-executable `command`, forbidden `env` keys, unknown placeholders, or unsupported resume attempts are rejected before creating an invocation row or spawning a process.
- Enforces the same permission ceilings (`inherit` / `readonly` / `workspace-write` / `full-access`), working directory checks, and background `task-run` guards as built-in drivers.
- Environment values and raw args are never included in `driverAvailability` reasons or UI responses.
