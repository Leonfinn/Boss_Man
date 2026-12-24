// BOS-3455's disk card builder now lives in packages/shared/src/disk-breakdown.ts (BOS-3472), so the TOTALS_CARDS register
// and its one reconciliation test run it beside every other totals card. Re-exported here for the server's existing imports.
export {
  diskBreakdown,
  folderLabel,
  foldersOnThisDisk,
  opencodeDatabasesNote,
  summariseOpencodeDatabases,
  type DiskBreakdown,
  type Folder,
  type FolderKey,
  type InsidePart,
  type OpencodeDatabases,
  type RunnerFolders,
} from "@boss-man/shared";
