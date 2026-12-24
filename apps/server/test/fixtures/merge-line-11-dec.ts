// Anonymised 24 h of live merge-queue rows (2026-12-11T00:00Z to 24:00Z), exported with merge_line_records for BOS-4254: the day
// the second account was suspended and 15 pushes were refused, on 13 tickets. Ticket ids are letters; agent names, host names,
// titles and commit ids are left out, and so is the "gate_fault" row in front of each "card" row. Times are minutes of the day.

export type LiveQueueRow = [minute: number, who: string, kind: "merged" | "left" | "check_failed" | "conflict" | "git_transport_retried" | "card"];

/** The words on each card, as the records kept them (cut before any "returned error" line); <who> is the ticket's letter. */
export const DEC11_CARD_TEXT = "Couldn't push the merge commit to bossman-ci/<who> for the git host's CI: remote: Your account is suspended. Please visit https://support.github";

export const DEC11_QUEUE_ROWS: LiveQueueRow[] = [
  [59, "A", "merged"], [60, "B", "merged"], [92, "C", "left"], [93, "C", "check_failed"], [164, "D", "merged"], [168, "E", "merged"],
  [224, "F", "merged"], [224, "G", "merged"], [250, "H", "merged"], [293, "I", "left"], [294, "I", "check_failed"], [295, "J", "merged"],
  [295, "K", "merged"], [295, "L", "merged"], [332, "M", "merged"], [350, "N", "merged"], [377, "O", "merged"], [387, "C", "left"],
  [406, "P", "merged"], [431, "Q", "merged"], [460, "R", "merged"], [478, "S", "merged"], [529, "T", "merged"], [536, "U", "merged"],
  [578, "V", "merged"], [652, "W", "merged"], [667, "X", "merged"], [674, "Y", "merged"], [679, "Z", "merged"], [687, "AA", "merged"],
  [690, "AB", "left"], [690, "AC", "left"], [691, "AD", "left"], [707, "AE", "merged"], [711, "AF", "merged"], [733, "AG", "merged"],
  [752, "AH", "git_transport_retried"], [753, "AI", "merged"], [754, "AH", "merged"], [754, "AJ", "left"], [754, "AJ", "conflict"],
  [758, "AD", "left"], [765, "AK", "merged"], [766, "AL", "merged"], [772, "AM", "merged"], [800, "AN", "left"],
  [800, "AN", "check_failed"], [825, "AO", "merged"], [839, "AP", "merged"], [839, "AQ", "merged"], [844, "AR", "git_transport_retried"],
  [845, "I", "merged"], [871, "AS", "left"], [892, "AT", "merged"], [896, "AR", "merged"], [948, "AS", "left"], [968, "AU", "left"],
  [971, "AV", "merged"], [1040, "AW", "merged"], [1049, "AD", "merged"], [1073, "AX", "merged"], [1074, "AB", "merged"],
  [1120, "AY", "merged"], [1121, "AZ", "left"], [1121, "AZ", "conflict"], [1134, "AC", "merged"], [1138, "AN", "left"],
  [1174, "AJ", "left"], [1180, "BA", "merged"], [1211, "BB", "merged"], [1277, "BC", "git_transport_retried"], [1278, "BD", "merged"],
  [1278, "BC", "merged"], [1279, "BE", "merged"], [1303, "BF", "merged"], [1315, "BG", "merged"],
  [1338, "BH", "card"], [1341, "BH", "card"], [1346, "BI", "card"], [1346, "BJ", "card"], [1346, "BK", "card"], [1346, "BL", "card"],
  [1347, "BM", "card"], [1348, "BH", "card"], [1348, "BN", "card"], [1348, "AZ", "card"], [1348, "BO", "card"], [1348, "BP", "card"],
  [1356, "AN", "card"], [1359, "BQ", "card"], [1359, "BR", "card"],
];
