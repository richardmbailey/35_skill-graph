export function runStatus(last) {
  if (!last || last.next) return "Run in progress";
  if (last.stopReason) return last.stopReason;
  if (last.limited) return "Step limit reached";
  if (last.handoff?.pending?.length) return "Finished with outstanding checks";
  return "Workflow complete";
}
