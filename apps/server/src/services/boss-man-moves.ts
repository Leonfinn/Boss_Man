// BOS-4636: the structured mark Boss Man writes on a ticket's state history row when Boss Man itself sends a ticket
// back (merge gate, pre-review check, pull request checks). The stuck-work ledger's backwards-move rule skips these
// rows by this record, never by the wording of the summary alone, so an unexplained move by a person or agent still
// raises the fault.

/** The `source` value on a state activity row written by Boss Man's own send-back. */
export const BOSS_MAN_SEND_BACK = "boss-man-send-back";

/** The activity detail for a state row written by Boss Man's send-back; `reason` is the short reason it went back. */
export const sendBackDetail = (reason: string): Record<string, unknown> => ({ source: BOSS_MAN_SEND_BACK, reason });
