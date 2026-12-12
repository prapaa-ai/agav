/** Directories skipped by file discovery, search, and project-wide `@` suggestions. */
export const FILE_SCAN_SKIP_DIRS: ReadonlySet<string> = new Set([
  "node_modules", ".git", "build", "dist", ".next", ".venv", "__pycache__", "coverage",
]);
