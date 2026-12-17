/**
 * Input and output of the lane classifier (lib/change-control/classify.ts).
 * The caller builds ChangeInput from GitHub's live PR data (files, modes,
 * contents at base and head). The classifier is a pure function of it.
 */

export type GitFileMode =
  | "100644" // regular file
  | "100755" // executable file
  | "120000" // symlink
  | "160000" // submodule (gitlink)
  | "040000" // directory/tree
  | (string & {});

export type ChangedFile = {
  /** Path at head (for removals: the removed path). */
  path: string;
  status: "added" | "modified" | "removed" | "renamed" | "copied";
  /** Path at base, for renames and copies. */
  previousPath?: string;
  /** Git mode at head (for removals: mode at base). */
  mode: GitFileMode;
  /** Git mode at base, when the file existed there. */
  previousMode?: GitFileMode;
  /** True when GitHub reports binary content or no text patch. */
  binary?: boolean;
  /** UTF-8 content at base, or null if it did not exist there. */
  before: string | null;
  /** UTF-8 content at head, or null if removed. */
  after: string | null;
};

export type ChangeInput = {
  files: ChangedFile[];
  /** True when the proposing run was triggered by untrusted input. */
  tainted: boolean;
  /** visaaa.permissions.json at base (main), or null if absent. */
  basePermissions: string | null;
};

export type Lane = "auto" | "owner" | "developer";

export type LaneDecision = {
  lane: Lane;
  /** Plain-language reasons, most important first. Never empty. */
  reasons: string[];
};
