/**
 * English spelling variant helpers (British vs. American English).
 *
 * Mirrors chineseScript.js (#975): explicit en-GB / en-US always wins; under
 * "auto" the preference applies to English passages without rewriting other
 * languages. Whisper accepts only base "en", so explicit en-GB gets a short
 * prompt bias, cleanup receives a spelling instruction, and delivery runs a
 * deterministic spelling pass for unambiguous words (covering raw dictation
 * when AI cleanup is off as well as small models that miss a spelling).
 *
 * See #889.
 */

/** @typedef {"as-transcribed" | "en-GB" | "en-US"} EnglishVariantPreference */
/** @typedef {"en-GB" | "en-US"} EnglishVariantTarget */

const VALID_PREFERENCES = new Set(["as-transcribed", "en-GB", "en-US"]);

const ASCII_LETTER_RE = /[A-Za-z]/;
const NON_ENGLISH_DIACRITIC_RE = /[äöüßÄÖÜéèêëàâçùûîïôœñáíóú¿¡ãõåøæąćęłńóśźż]/;

const ENGLISH_STOPWORDS = new Set([
  "the",
  "and",
  "that",
  "have",
  "for",
  "not",
  "with",
  "you",
  "this",
  "but",
  "from",
  "they",
  "will",
  "would",
  "there",
  "their",
  "what",
  "about",
  "which",
  "when",
  "make",
  "like",
  "just",
  "know",
  "into",
  "your",
  "could",
  "them",
  "than",
  "then",
  "been",
  "were",
  "are",
  "was",
  "our",
  "can",
  "please",
  "need",
  "want",
  "should",
  "we",
  "it",
  "of",
  "she",
  "he",
  "his",
  "her",
  "has",
  "had",
  "do",
  "does",
  "did",
  "don't",
  "it's",
  "we're",
  "i'm",
  "let's",
  "can't",
  "won't",
]);

const NON_ENGLISH_LATIN_STOPWORDS = new Set([
  // German
  "der",
  "die",
  "das",
  "und",
  "nicht",
  "ist",
  "ein",
  "eine",
  "mit",
  "für",
  "auf",
  "von",
  "ich",
  "wir",
  "sie",
  "auch",
  "sehr",
  // French
  "le",
  "la",
  "les",
  "des",
  "une",
  "est",
  "pour",
  "avec",
  "dans",
  "sur",
  "pas",
  "nous",
  "vous",
  "très",
  "mais",
  "sont",
  // Spanish
  "el",
  "los",
  "las",
  "una",
  "por",
  "para",
  "con",
  "pero",
  "como",
  "está",
  "muy",
  "que",
  "del",
  // Dutch
  "het",
  "een",
  "van",
  "voor",
  "met",
  "niet",
  "zijn",
  // Italian
  "il",
  "gli",
  "della",
  "che",
  "non",
  "sono",
  "per",
  "molto",
  // Portuguese
  "uma",
  "não",
  "com",
  "dos",
  "muito",
  // Nordic
  "och",
  "att",
  "det",
  "som",
  "är",
  "inte",
  "med",
]);

// Standard prose hyphen prefixes: allows "multi-colored" -> "multi-coloured"
// without touching CSS/code tokens like "background-color" or "text-center".
const PROSE_HYPHEN_PREFIXES = new Set([
  "anti",
  "auto",
  "bi",
  "co",
  "counter",
  "cross",
  "de",
  "dis",
  "full",
  "half",
  "inter",
  "macro",
  "micro",
  "mini",
  "mis",
  "multi",
  "neo",
  "non",
  "out",
  "over",
  "post",
  "pre",
  "re",
  "self",
  "semi",
  "sub",
  "super",
  "three",
  "tri",
  "two",
  "un",
  "under",
  "well",
]);

// Matches protected spans that must never be rewritten:
// 1. Fenced code blocks, 2. Inline code, 3. URLs, 4. Emails,
// 5. Unix/Windows file paths, 6. Identifiers containing underscores, dots, or internal capitals.
const PROTECTED_SPAN_RE =
  /```[\s\S]*?```|`[^`\n]+`|https?:\/\/[^\s<>()]+|www\.[^\s<>()]+|\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b|(?:~\/|\.\.?\/|\/[\w.-]+\/|[A-Za-z]:\\)[^\s<>()]+|\b[A-Za-z]+(?:_[A-Za-z0-9]+)+\b|\b[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Z][a-z]+[A-Z][A-Za-z0-9]*\b/g;

// --- Curated unambiguous US <-> UK spelling pairs ---
// Context-sensitive words (program/programme, check/cheque, practice/practise,
// license/licence, tire/tyre, curb/kerb, draft/draught, story/storey, bare meter/metre)
// are intentionally excluded from deterministic conversion so prose/code/verbs are
// never corrupted; the LLM cleanup prompt handles those in context.

/** @type {Array<[string, string]>} */
const BASE_PAIRS = [
  // -or / -our (explicit forms so humorous/vigorous/glamorous/rigorous/honorary stay intact)
  ["armor", "armour"],
  ["armored", "armoured"],
  ["armoring", "armouring"],
  ["armors", "armours"],
  ["armory", "armoury"],
  ["armories", "armouries"],
  ["behavior", "behaviour"],
  ["behaviors", "behaviours"],
  ["behavioral", "behavioural"],
  ["behaviorally", "behaviourally"],
  ["behaviorism", "behaviourism"],
  ["behaviorist", "behaviourist"],
  ["behaviorists", "behaviourists"],
  ["candor", "candour"],
  ["clamor", "clamour"],
  ["clamored", "clamoured"],
  ["clamoring", "clamouring"],
  ["clamors", "clamours"],
  ["color", "colour"],
  ["colored", "coloured"],
  ["coloring", "colouring"],
  ["colorings", "colourings"],
  ["colors", "colours"],
  ["colorful", "colourful"],
  ["colorfully", "colourfully"],
  ["colorfulness", "colourfulness"],
  ["colorless", "colourless"],
  ["colorist", "colourist"],
  ["colorists", "colourists"],
  ["discolor", "discolour"],
  ["discolored", "discoloured"],
  ["discoloring", "discolouring"],
  ["discolors", "discolours"],
  ["recolor", "recolour"],
  ["recolored", "recoloured"],
  ["recoloring", "recolouring"],
  ["recolors", "recolours"],
  ["watercolor", "watercolour"],
  ["watercolors", "watercolours"],
  ["demeanor", "demeanour"],
  ["demeanors", "demeanours"],
  ["endeavor", "endeavour"],
  ["endeavored", "endeavoured"],
  ["endeavoring", "endeavouring"],
  ["endeavors", "endeavours"],
  ["favor", "favour"],
  ["favored", "favoured"],
  ["favoring", "favouring"],
  ["favors", "favours"],
  ["favorable", "favourable"],
  ["favorably", "favourably"],
  ["unfavorable", "unfavourable"],
  ["unfavorably", "unfavourably"],
  ["favorite", "favourite"],
  ["favorites", "favourites"],
  ["favoritism", "favouritism"],
  ["disfavor", "disfavour"],
  ["fervor", "fervour"],
  ["flavor", "flavour"],
  ["flavored", "flavoured"],
  ["flavoring", "flavouring"],
  ["flavorings", "flavourings"],
  ["flavors", "flavours"],
  ["flavorful", "flavourful"],
  ["flavorless", "flavourless"],
  ["glamor", "glamour"],
  ["harbor", "harbour"],
  ["harbored", "harboured"],
  ["harboring", "harbouring"],
  ["harbors", "harbours"],
  ["honor", "honour"],
  ["honored", "honoured"],
  ["honoring", "honouring"],
  ["honors", "honours"],
  ["honorable", "honourable"],
  ["honorably", "honourably"],
  ["dishonor", "dishonour"],
  ["dishonored", "dishonoured"],
  ["dishonoring", "dishonouring"],
  ["dishonors", "dishonours"],
  ["dishonorable", "dishonourable"],
  ["humor", "humour"],
  ["humored", "humoured"],
  ["humoring", "humouring"],
  ["humors", "humours"],
  ["humorless", "humourless"],
  ["labor", "labour"],
  ["labored", "laboured"],
  ["laboring", "labouring"],
  ["labors", "labours"],
  ["laborer", "labourer"],
  ["laborers", "labourers"],
  ["belabor", "belabour"],
  ["belabored", "belaboured"],
  ["belaboring", "belabouring"],
  ["neighbor", "neighbour"],
  ["neighbored", "neighboured"],
  ["neighboring", "neighbouring"],
  ["neighbors", "neighbours"],
  ["neighborhood", "neighbourhood"],
  ["neighborhoods", "neighbourhoods"],
  ["neighborly", "neighbourly"],
  ["odor", "odour"],
  ["odors", "odours"],
  ["odorless", "odourless"],
  ["parlor", "parlour"],
  ["parlors", "parlours"],
  ["rancor", "rancour"],
  ["rigor", "rigour"],
  ["rigors", "rigours"],
  ["rumor", "rumour"],
  ["rumored", "rumoured"],
  ["rumoring", "rumouring"],
  ["rumors", "rumours"],
  ["savior", "saviour"],
  ["saviors", "saviours"],
  ["savor", "savour"],
  ["savored", "savoured"],
  ["savoring", "savouring"],
  ["savors", "savours"],
  ["savory", "savoury"],
  ["splendor", "splendour"],
  ["splendors", "splendours"],
  ["succor", "succour"],
  ["tumor", "tumour"],
  ["tumors", "tumours"],
  ["valor", "valour"],
  ["vapor", "vapour"],
  ["vapors", "vapours"],
  ["vigor", "vigour"],

  // -er / -re
  ["caliber", "calibre"],
  ["calibers", "calibres"],
  ["center", "centre"],
  ["centered", "centred"],
  ["centering", "centring"],
  ["centers", "centres"],
  ["epicenter", "epicentre"],
  ["epicenters", "epicentres"],
  ["recenter", "recentre"],
  ["recentered", "recentred"],
  ["recentering", "recentring"],
  ["fiber", "fibre"],
  ["fibers", "fibres"],
  ["fiberglass", "fibreglass"],
  ["luster", "lustre"],
  ["maneuver", "manoeuvre"],
  ["maneuvered", "manoeuvred"],
  ["maneuvering", "manoeuvring"],
  ["maneuvers", "manoeuvres"],
  ["maneuverable", "manoeuvrable"],
  ["meager", "meagre"],
  ["miter", "mitre"],
  ["ocher", "ochre"],
  ["saber", "sabre"],
  ["sabers", "sabres"],
  ["scepter", "sceptre"],
  ["scepters", "sceptres"],
  ["sepulcher", "sepulchre"],
  ["somber", "sombre"],
  ["specter", "spectre"],
  ["specters", "spectres"],
  ["theater", "theatre"],
  ["theaters", "theatres"],
  ["amphitheater", "amphitheatre"],
  ["amphitheaters", "amphitheatres"],
  ["kilometer", "kilometre"],
  ["kilometers", "kilometres"],
  ["centimeter", "centimetre"],
  ["centimeters", "centimetres"],
  ["millimeter", "millimetre"],
  ["millimeters", "millimetres"],
  ["micrometer", "micrometre"],
  ["micrometers", "micrometres"],
  ["nanometer", "nanometre"],
  ["nanometers", "nanometres"],
  ["liter", "litre"],
  ["liters", "litres"],
  ["milliliter", "millilitre"],
  ["milliliters", "millilitres"],
  ["centiliter", "centilitre"],
  ["centiliters", "centilitres"],
  ["deciliter", "decilitre"],
  ["deciliters", "decilitres"],

  // -ense / -ence
  ["defense", "defence"],
  ["defenses", "defences"],
  ["defenseless", "defenceless"],
  ["offense", "offence"],
  ["offenses", "offences"],
  ["pretense", "pretence"],
  ["pretenses", "pretences"],

  // -og / -ogue
  ["analog", "analogue"],
  ["analogs", "analogues"],
  ["catalog", "catalogue"],
  ["catalogs", "catalogues"],
  ["cataloged", "catalogued"],
  ["cataloging", "cataloguing"],
  ["dialog", "dialogue"],
  ["dialogs", "dialogues"],
  ["epilog", "epilogue"],
  ["epilogs", "epilogues"],
  ["monolog", "monologue"],
  ["monologs", "monologues"],
  ["prolog", "prologue"],
  ["prologs", "prologues"],
  ["travelog", "travelogue"],
  ["travelogs", "travelogues"],

  // Doubled -l- and -ll / -l
  ["appall", "appal"],
  ["appalls", "appals"],
  ["canceled", "cancelled"],
  ["canceling", "cancelling"],
  ["channeled", "channelled"],
  ["channeling", "channelling"],
  ["counseled", "counselled"],
  ["counseling", "counselling"],
  ["counselor", "counsellor"],
  ["counselors", "counsellors"],
  ["dialed", "dialled"],
  ["dialing", "dialling"],
  ["distill", "distil"],
  ["distills", "distils"],
  ["enroll", "enrol"],
  ["enrolls", "enrols"],
  ["enrollment", "enrolment"],
  ["enrollments", "enrolments"],
  ["enthrall", "enthral"],
  ["enthralls", "enthrals"],
  ["equaled", "equalled"],
  ["equaling", "equalling"],
  ["fueled", "fuelled"],
  ["fueling", "fuelling"],
  ["fulfill", "fulfil"],
  ["fulfills", "fulfils"],
  ["fulfillment", "fulfilment"],
  ["funneled", "funnelled"],
  ["funneling", "funnelling"],
  ["initialed", "initialled"],
  ["initialing", "initialling"],
  ["installment", "instalment"],
  ["installments", "instalments"],
  ["instill", "instil"],
  ["instills", "instils"],
  ["jeweled", "jewelled"],
  ["jeweler", "jeweller"],
  ["jewelers", "jewellers"],
  ["jewelry", "jewellery"],
  ["labeled", "labelled"],
  ["labeling", "labelling"],
  ["leveled", "levelled"],
  ["leveling", "levelling"],
  ["marshaled", "marshalled"],
  ["marshaling", "marshalling"],
  ["marveled", "marvelled"],
  ["marveling", "marvelling"],
  ["modeled", "modelled"],
  ["modeling", "modelling"],
  ["modeler", "modeller"],
  ["modelers", "modellers"],
  ["paneled", "panelled"],
  ["paneling", "panelling"],
  ["pedaled", "pedalled"],
  ["pedaling", "pedalling"],
  ["quarreled", "quarrelled"],
  ["quarreling", "quarrelling"],
  ["remodeling", "remodelling"],
  ["remodeled", "remodelled"],
  ["rivaled", "rivalled"],
  ["rivaling", "rivalling"],
  ["shoveled", "shovelled"],
  ["shoveling", "shovelling"],
  ["signaled", "signalled"],
  ["signaling", "signalling"],
  ["skillful", "skilful"],
  ["skillfully", "skilfully"],
  ["spiraled", "spiralled"],
  ["spiraling", "spiralling"],
  ["totaled", "totalled"],
  ["totaling", "totalling"],
  ["traveled", "travelled"],
  ["traveling", "travelling"],
  ["traveler", "traveller"],
  ["travelers", "travellers"],
  ["tunneled", "tunnelled"],
  ["tunneling", "tunnelling"],
  ["unlabeled", "unlabelled"],
  ["unraveled", "unravelled"],
  ["unraveling", "unravelling"],
  ["willful", "wilful"],
  ["willfully", "wilfully"],
  ["woolen", "woollen"],
  ["woolens", "woollens"],

  // ae / oe and medical/academic
  ["anemia", "anaemia"],
  ["anemic", "anaemic"],
  ["anesthesia", "anaesthesia"],
  ["anesthetic", "anaesthetic"],
  ["anesthetics", "anaesthetics"],
  ["anesthesiologist", "anaesthesiologist"],
  ["anesthesiologists", "anaesthesiologists"],
  ["anesthetist", "anaesthetist"],
  ["anesthetists", "anaesthetists"],
  ["anesthetize", "anaesthetise"],
  ["anesthetized", "anaesthetised"],
  ["archeology", "archaeology"],
  ["archeological", "archaeological"],
  ["archeologist", "archaeologist"],
  ["archeologists", "archaeologists"],
  ["artifact", "artefact"],
  ["artifacts", "artefacts"],
  ["diarrhea", "diarrhoea"],
  ["esophagus", "oesophagus"],
  ["estrogen", "oestrogen"],
  ["fetus", "foetus"],
  ["fetuses", "foetuses"],
  ["gynecology", "gynaecology"],
  ["gynecological", "gynaecological"],
  ["gynecologist", "gynaecologist"],
  ["gynecologists", "gynaecologists"],
  ["hematology", "haematology"],
  ["hemoglobin", "haemoglobin"],
  ["hemorrhage", "haemorrhage"],
  ["hemorrhaged", "haemorrhaged"],
  ["hemorrhaging", "haemorrhaging"],
  ["hemorrhages", "haemorrhages"],
  ["leukemia", "leukaemia"],
  ["orthopedic", "orthopaedic"],
  ["orthopedics", "orthopaedics"],
  ["pediatric", "paediatric"],
  ["pediatrician", "paediatrician"],
  ["pediatricians", "paediatricians"],
  ["pediatrics", "paediatrics"],

  // -yze / -yse
  ["analyze", "analyse"],
  ["analyzed", "analysed"],
  ["analyzes", "analyses"],
  ["analyzing", "analysing"],
  ["analyzer", "analyser"],
  ["analyzers", "analysers"],
  ["reanalyze", "reanalyse"],
  ["reanalyzed", "reanalysed"],
  ["reanalyzing", "reanalysing"],
  ["catalyze", "catalyse"],
  ["catalyzed", "catalysed"],
  ["catalyzes", "catalyses"],
  ["catalyzing", "catalysing"],
  ["paralyze", "paralyse"],
  ["paralyzed", "paralysed"],
  ["paralyzes", "paralyses"],
  ["paralyzing", "paralysing"],

  // Miscellaneous unambiguous pairs
  ["aging", "ageing"],
  ["airplane", "aeroplane"],
  ["airplanes", "aeroplanes"],
  ["aluminum", "aluminium"],
  ["checkbook", "chequebook"],
  ["checkbooks", "chequebooks"],
  ["cozy", "cosy"],
  ["cozier", "cosier"],
  ["coziest", "cosiest"],
  ["cozily", "cosily"],
  ["coziness", "cosiness"],
  ["grayed", "greyed"],
  ["graying", "greying"],
  ["grayish", "greyish"],
  ["grayscale", "greyscale"],
  ["mustache", "moustache"],
  ["mustaches", "moustaches"],
  ["pajama", "pyjama"],
  ["pajamas", "pyjamas"],
  ["plow", "plough"],
  ["plowed", "ploughed"],
  ["plowing", "ploughing"],
  ["plows", "ploughs"],
  ["skeptic", "sceptic"],
  ["skeptics", "sceptics"],
  ["skeptical", "sceptical"],
  ["skeptically", "sceptically"],
  ["skepticism", "scepticism"],
  ["specialty", "speciality"],
  ["specialties", "specialities"],
];

// Productive -ize / -ise verbs (expanded to -ize/-izes/-ized/-izing/-izer/-izers/-ization/-izations/-izable).
const IZE_ROOTS = [
  "accessor",
  "acclimat",
  "actual",
  "agon",
  "alphabet",
  "amort",
  "anatom",
  "anonym",
  "antagon",
  "apolog",
  "appet",
  "author",
  "bapt",
  "brutal",
  "canon",
  "capital",
  "categor",
  "central",
  "character",
  "civil",
  "commercial",
  "compartmental",
  "computer",
  "conceptual",
  "contextual",
  "criminal",
  "critic",
  "crystall",
  "custom",
  "decentral",
  "dehuman",
  "democrat",
  "demon",
  "demoral",
  "deput",
  "desensit",
  "destabil",
  "digit",
  "dramat",
  "econom",
  "editorial",
  "emphas",
  "energ",
  "equal",
  "eulog",
  "evangel",
  "external",
  "familiar",
  "fantas",
  "fertil",
  "fictional",
  "final",
  "formal",
  "fossil",
  "fratern",
  "galvan",
  "general",
  "global",
  "harmon",
  "hospital",
  "human",
  "hypnot",
  "hypothes",
  "ideal",
  "idol",
  "immobil",
  "immortal",
  "immun",
  "incentiv",
  "industrial",
  "initial",
  "institutional",
  "internal",
  "international",
  "ion",
  "italic",
  "item",
  "jeopard",
  "legal",
  "legitim",
  "liberal",
  "local",
  "magnet",
  "marginal",
  "material",
  "maxim",
  "mechan",
  "memorial",
  "memor",
  "mesmer",
  "metabol",
  "minim",
  "mobil",
  "modern",
  "moistur",
  "monet",
  "monopol",
  "moral",
  "national",
  "natural",
  "neutral",
  "normal",
  "optim",
  "organ",
  "ostrac",
  "oxid",
  "pasteur",
  "patron",
  "penal",
  "personal",
  "philosoph",
  "plagiar",
  "polar",
  "politic",
  "polymer",
  "popular",
  "pressur",
  "priorit",
  "privat",
  "public",
  "pulver",
  "quant",
  "radical",
  "random",
  "rational",
  "real",
  "recogn",
  "reorgan",
  "revital",
  "revolution",
  "romantic",
  "sanit",
  "satir",
  "scandal",
  "scrutin",
  "sensational",
  "sensit",
  "serial",
  "social",
  "special",
  "stabil",
  "standard",
  "steril",
  "stigmat",
  "styl",
  "subsid",
  "summar",
  "symbol",
  "sympath",
  "synchron",
  "synthes",
  "systemat",
  "tantal",
  "tempor",
  "terror",
  "theor",
  "tranquil",
  "traumat",
  "trivial",
  "unauthor",
  "unorgan",
  "unrecogn",
  "urban",
  "util",
  "vandal",
  "vapor",
  "verbal",
  "victim",
  "visual",
  "vital",
  "vocal",
  "vulcan",
  "western",
];

const IZE_SUFFIXES = [
  ["ize", "ise"],
  ["izes", "ises"],
  ["ized", "ised"],
  ["izing", "ising"],
  ["izer", "iser"],
  ["izers", "isers"],
  ["ization", "isation"],
  ["izations", "isations"],
  ["izable", "isable"],
];

/** @type {Map<string, string>} */
const US_TO_UK = new Map();
/** @type {Map<string, string>} */
const UK_TO_US = new Map();

function registerPair(us, uk) {
  US_TO_UK.set(us, uk);
  UK_TO_US.set(uk, us);
}

for (const [us, uk] of BASE_PAIRS) {
  registerPair(us, uk);
}
for (const root of IZE_ROOTS) {
  for (const [usSuffix, ukSuffix] of IZE_SUFFIXES) {
    registerPair(root + usSuffix, root + ukSuffix);
  }
}

// Lowercase-only US -> UK pairs (avoids rewriting surnames like "Gray").
const LOWERCASE_ONLY_US_TO_UK = new Map([["gray", "grey"]]);

/**
 * @param {string | null | undefined} value
 * @returns {EnglishVariantPreference}
 */
export function normalizeEnglishVariantPreference(value) {
  if (VALID_PREFERENCES.has(value)) return value;
  return "as-transcribed";
}

/**
 * Infer an English variant preference from a user's spoken language list when
 * exactly one English regional variant is selected.
 *
 * @param {readonly string[] | null | undefined} spokenLanguages
 * @returns {EnglishVariantTarget | null}
 */
export function inferEnglishVariantFromLanguages(spokenLanguages) {
  if (!Array.isArray(spokenLanguages) || spokenLanguages.length === 0) return null;
  const hasGb = spokenLanguages.includes("en-GB");
  const hasUs = spokenLanguages.includes("en-US");
  if (hasGb && !hasUs) return "en-GB";
  if (hasUs && !hasGb) return "en-US";
  return null;
}

/**
 * Conservative heuristic for "auto" mode so non-English Latin sentences
 * (e.g. German "Der Dialog ist gut" or Spanish "El color es azul") are never
 * rewritten by an English spelling preference.
 *
 * @param {string | null | undefined} text
 * @returns {boolean}
 */
export function isLikelyEnglishForSpelling(text) {
  if (!text || !ASCII_LETTER_RE.test(text)) return false;

  const words = text.toLowerCase().match(/[a-z\u00c0-\u024f]+(?:'[a-z]+)?/g);
  if (!words || words.length === 0) return false;

  let englishHits = 0;
  let nonEnglishHits = 0;
  for (const word of words) {
    if (ENGLISH_STOPWORDS.has(word)) englishHits++;
    if (NON_ENGLISH_LATIN_STOPWORDS.has(word)) nonEnglishHits++;
  }

  if (nonEnglishHits > englishHits) return false;
  if (NON_ENGLISH_DIACRITIC_RE.test(text) && englishHits === 0) return false;
  return true;
}

/**
 * Resolve the English spelling target from preferred language + auto-detect preference.
 *
 * Explicit en-GB / en-US always win. Under "auto", omit `text` when building a
 * Whisper prompt (never bias auto-detection) and pass `text` at delivery.
 *
 * @param {string | null | undefined} preferredLanguage
 * @param {string | null | undefined} englishVariantPreference
 * @param {string | null | undefined} [text]
 * @returns {EnglishVariantTarget | null}
 */
export function resolveEnglishVariantTarget(preferredLanguage, englishVariantPreference, text) {
  if (preferredLanguage === "en-GB") return "en-GB";
  if (preferredLanguage === "en-US") return "en-US";

  if (!preferredLanguage || preferredLanguage === "auto") {
    if (text === undefined) return null;
    const preference = normalizeEnglishVariantPreference(englishVariantPreference);
    if ((preference === "en-GB" || preference === "en-US") && isLikelyEnglishForSpelling(text)) {
      return preference;
    }
  }

  return null;
}

/**
 * Short Whisper prompt bias for explicit British English. US English is already
 * Whisper's default, so it needs no bias.
 *
 * @param {EnglishVariantTarget | null} target
 * @returns {string | null}
 */
export function getEnglishVariantPromptBias(target) {
  if (target === "en-GB") {
    return "British English: colour, organise, centre, defence, travelled.";
  }
  return null;
}

function matchCasing(source, replacement) {
  if (source === source.toLowerCase()) return replacement;
  if (source === source.toUpperCase()) return replacement.toUpperCase();
  if (source[0] === source[0].toUpperCase() && source.slice(1) === source.slice(1).toLowerCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

function convertSegment(segment, target, preservedLower) {
  const table = target === "en-GB" ? US_TO_UK : UK_TO_US;

  // Match plain words and hyphenated compounds so we can guard non-prose CSS/code kebab tokens.
  return segment.replace(/\b[A-Za-z]+(?:-[A-Za-z]+)*\b/g, (token) => {
    const lowerToken = token.toLowerCase();
    if (preservedLower.has(lowerToken)) return token;

    if (!token.includes("-")) {
      if (target === "en-GB" && LOWERCASE_ONLY_US_TO_UK.has(token)) {
        return LOWERCASE_ONLY_US_TO_UK.get(token);
      }
      const mapped = table.get(lowerToken);
      return mapped ? matchCasing(token, mapped) : token;
    }

    const parts = token.split("-");
    if (parts.length !== 2) return token;
    const [left, right] = parts;
    const leftLower = left.toLowerCase();
    const rightLower = right.toLowerCase();
    if (!PROSE_HYPHEN_PREFIXES.has(leftLower)) return token;
    if (preservedLower.has(rightLower)) return token;

    const mappedRight = table.get(rightLower);
    return mappedRight ? `${left}-${matchCasing(right, mappedRight)}` : token;
  });
}

/**
 * Apply deterministic US <-> UK spelling conversion for unambiguous words.
 * Preserves casing, code/URLs/emails/paths/identifiers, and Custom Dictionary entries.
 *
 * @param {string | null | undefined} text
 * @param {EnglishVariantTarget | null} target
 * @param {{ preserveWords?: readonly string[] }} [options]
 * @returns {string}
 */
export function applyEnglishSpelling(text, target, options = {}) {
  if (!text || !target || !ASCII_LETTER_RE.test(text)) return text || "";

  const preservedLower = new Set();
  if (Array.isArray(options.preserveWords)) {
    for (const word of options.preserveWords) {
      if (typeof word === "string" && word.trim()) {
        preservedLower.add(word.trim().toLowerCase());
      }
    }
  }

  let output = "";
  let lastIndex = 0;
  PROTECTED_SPAN_RE.lastIndex = 0;

  let match;
  while ((match = PROTECTED_SPAN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      output += convertSegment(text.slice(lastIndex, match.index), target, preservedLower);
    }
    output += match[0];
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    output += convertSegment(text.slice(lastIndex), target, preservedLower);
  }

  return output;
}
