# Shell extension source

- `debug-guard.ts`: Purpose: suppress Pi's global debug dump callback while sensitive custom screens are mounted.
- `extension.ts`: Purpose: run session PTY tasks with local interactive terminal input.
- `shell-screen.ts`: Purpose: display bounded PTY output and forward local input while a task runs.
- `shell-text.ts`: Purpose: preserve graphic shell text while neutralizing terminal controls and bounding retained text.
- `task-registry.ts`: Purpose: own bounded session PTY tasks independently of transient input screens.
