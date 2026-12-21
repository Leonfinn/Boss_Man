// BOS-3455's disk card builder now lives in packages/shared/src/disk-breakdown.ts (BOS-3472), so the TOTALS_CARDS register
// and its one reconciliation test run it beside every other totals card. Re-exported here for the server's existing imports.
export { diskBreakdown, folderLabel, foldersOnThisDisk, type DiskBreakdown, type Folder, type FolderKey, type RunnerFolders } from "@boss-man/shared";
