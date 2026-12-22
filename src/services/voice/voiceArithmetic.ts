// Only complete, self-contained calculations. A reference to a note or an
// earlier answer needs the usual context.
const SMALL =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " "
  );
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const NUMBER = String.raw`(?:\d+(?:[.,]\d+)?|${SMALL.join("|")}|(?:${TENS.join("|")})(?:[ -](?:${SMALL.slice(1, 10).join("|")}))?)`;
const END = String.raw`(?:,?\s+please)?[?.!]?$`;
const CALCULATION = new RegExp(
  String.raw`^(?:(?:what(?: is|['’]s)|calculate|how much is)\s+)?(${NUMBER})\s*([+×÷*/−]|-(?![a-z])|plus|minus|times|divided by|multiplied by)\s*(${NUMBER})${END}`,
  "u"
);
const FOLLOW_UP = new RegExp(
  String.raw`^(?:now,? )?(?:add (${NUMBER}) to|subtract (${NUMBER}) from) (?:that(?: number| result)?|it|the result)${END}`,
  "u"
);
const PREVIOUS_ANSWER = /^The answer is (minus )?(\d+)\.$/;

// Recognition can turn a spoken operand into a noun phrase. Only ask again
// when it follows a calculation and explicitly refers back to that number.
export function unclearVoiceOperand(text: string, previousReply?: string): boolean {
  return (
    !!previousReply &&
    PREVIOUS_ANSWER.test(previousReply) &&
    /^(?:now,? )?(?:add|subtract) an? (?!half|quarter|dozen|hundred|thousand|million|billion)[a-z]+ (?:into|to|from) that number[?.!]?$/i.test(
      text.trim()
    )
  );
}

function calculation(text: string) {
  const request = text.trim();
  // A compact answer like 12/4 or 3-2 can be a date or a score.
  return /^\d+[-/]\d+[?.!]?$/.test(request) ? null : CALCULATION.exec(request.toLowerCase());
}

export function isStandaloneCalculation(text: string): boolean {
  return Boolean(calculation(text));
}

function integer(token: string): number {
  if (/^\d/.test(token)) return /[.,]/.test(token) ? NaN : Number(token);
  const [word, unit] = token.split(/[ -]/);
  const small = SMALL.indexOf(word);
  if (small >= 0) return small;
  return (TENS.indexOf(word) + 2) * 10 + (unit ? SMALL.indexOf(unit) : 0);
}

function answer(a: number, operator: string, b: number): string | undefined {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return;
  let result: number;
  switch (operator) {
    case "+":
    case "plus":
      result = a + b;
      break;
    case "-":
    case "−":
    case "minus":
      result = a - b;
      break;
    case "*":
    case "×":
    case "times":
    case "multiplied by":
      result = a * b;
      break;
    case "/":
    case "÷":
    case "divided by":
      if (a % b !== 0) return;
      result = a / b;
      break;
    default:
      return;
  }
  if (!Number.isSafeInteger(result)) return;
  return `The answer is ${result < 0 ? "minus " : ""}${Math.abs(result)}.`;
}

// Exact integer results avoid both model arithmetic errors and a hosted round trip.
export function voiceArithmeticReply(text: string, previousReply?: string): string | undefined {
  const match = calculation(text);
  if (match) return answer(integer(match[1]), match[2], integer(match[3]));

  // Never pull a number out of an unrelated reply with dates, prices or IDs.
  const previous = previousReply?.match(PREVIOUS_ANSWER);
  if (!previous) return;
  const follow = FOLLOW_UP.exec(text.trim().toLowerCase());
  if (!follow) return;
  const value = Number(previous[2]) * (previous[1] ? -1 : 1);
  return answer(value, follow[1] ? "+" : "-", integer(follow[1] ?? follow[2]));
}
