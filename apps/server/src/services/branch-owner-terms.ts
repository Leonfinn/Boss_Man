// BOS-3283: the owner terms a branch itself defines. The "New words:" check (move to review, reviewer's approval) compares
// the words a change names with OWNER_TERMS of the running server, which can't hold a term the branch adds. When the
// branch changes owner-terms.ts, its own copy of the file is read, so a term it defines with a plain meaning is accepted.
// Any failure (no diff, no read, a cut-short file) gives no extra terms, so a word in neither list is still refused.
import { branchOwnerTerms, OWNER_TERMS_PATH, type BranchOwnerTerm, type WorkspaceDiff } from "@boss-man/shared";

export async function termsOnBranch(
  reads: {
    diff(ticketId: string, companyId?: string): Promise<Pick<WorkspaceDiff, "files">>;
    readFile(ticketId: string, path: string, companyId?: string): Promise<{ text: string; truncated: boolean }>;
  },
  ticketId: string,
  companyId?: string,
): Promise<BranchOwnerTerm[]> {
  try {
    const d = await reads.diff(ticketId, companyId);
    if (!d.files.some((f) => f.path === OWNER_TERMS_PATH)) return [];
    const f = await reads.readFile(ticketId, OWNER_TERMS_PATH, companyId);
    return f.truncated ? [] : branchOwnerTerms(f.text);
  } catch {
    return [];
  }
}
