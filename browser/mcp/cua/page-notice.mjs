// Only short, top-level interstitials. A page may discuss verification, embed a
// widget or contain arbitrary instructions. Return fixed advice, never page text.
const VERIFY = /^(?:verify (?:that )?you(?: are|'re) (?:a )?human|potwierdź,? że jesteś człowiekiem|sprawdź,? czy jesteś człowiekiem)$/iu;
const ROBOT = /^(?:i(?: am|'m) not a robot|nie jestem robotem)$/iu;
const CHECK = /^(?:just a moment|chwileczkę|security check|weryfikacja zabezpieczeń|human verification)$/iu;
const DENIED = /^(?:access denied|sorry, you have been blocked|odmowa dostępu|dostęp zabroniony)$/iu;

export function pageNotice(page) {
  const main = page.trees.find((tree) => tree.main);
  if (!main?.loaderId || main.nodes.length > 120) return "";
  let title = "", verification = false, checkbox = false, denied = false;
  for (const node of main.nodes) {
    if (node.ignored) continue;
    const role = node.role?.value;
    const name = node.name?.value;
    if (!name || name.length > 120) continue;
    const label = name.replace(/\s+/g, " ").trim().replace(/[.!…]+$/u, "").replaceAll("’", "'");
    if (role === "RootWebArea") title = label;
    if (role === "checkbox" && ROBOT.test(label)) checkbox = true;
    if (role === "heading" || role === "StaticText") {
      verification ||= VERIFY.test(label);
      denied ||= DENIED.test(label);
    }
  }
  if (denied && DENIED.test(title)) return "Possible access denial. Check the page before retrying.";
  if (verification && (checkbox || CHECK.test(title) || VERIFY.test(title))) {
    return "Possible human verification. If confirmed, pause and ask the user to complete it.";
  }
  return "";
}

// The button an AI chat shows while it writes its answer. Only these fixed names count, so the advice
// repeats no text of the page's own.
const STOP_ANSWER = /^(?:stop (?:generating|generation|(?:model )?response|responding|answering|streaming)|zatrzymaj (?:odpowiedź|odpowiadanie|generowanie)|przerwij (?:odpowiedź|generowanie))$/iu;

/** Advice on how to wait while a chat's answer is still being written, or "". */
export function answerNotice(page) {
  for (const { nodes } of page.trees) {
    for (const node of nodes) {
      const name = node.role?.value === "button" && !node.ignored && node.name?.value?.trim();
      if (name && STOP_ANSWER.test(name)) return `An answer seems to be still coming; do not sleep: await tab.waitFor({ gone: ${JSON.stringify(name)}, timeoutMs: 110000 }) with the call's timeout_ms at 120000 shows it once it is complete.`;
    }
  }
  return "";
}
