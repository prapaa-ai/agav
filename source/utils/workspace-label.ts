/**
 * The workspace segment: the directory name, plus the branch (or short commit)
 * in parentheses when inside a git repository. Outside a repository the branch
 * is null and only the directory name is shown.
 */
export function formatWorkspaceSegment(dirName: string, branch: string | null | undefined): string {
  return branch ? `${dirName} (${branch})` : dirName;
}
