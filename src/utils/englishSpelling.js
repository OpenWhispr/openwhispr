/**
 * English spelling variant helpers (British vs. American English).
 *
 * Mirrors chineseScript.js (#975): explicit en-GB / en-US always wins; under
 * "auto" or bare "en", the preference applies to English passages without
 * rewriting other languages. Cleanup receives a spelling instruction, and
 * delivery runs a deterministic pass for unambiguous words (covering raw
 * dictation when AI cleanup is off as well as small models that miss a spelling).
 *
 * See #889.
 */

/** @typedef {"as-transcribed" | "en-GB" | "en-US"} EnglishVariantPreference */
/** @typedef {"en-GB" | "en-US"} EnglishVariantTarget */

const VALID_PREFERENCES = new Set(["as-transcribed", "en-GB", "en-US"]);

const ASCII_LETTER_RE = /[A-Za-z]/;
const NON_ENGLISH_DIACRITIC_RE = /[äöüßÄÖÜéèêëàâçùûîïôœñáíóú¿¡ãõåøæąćęłńóśźż]/;
const UNICODE_WORD_OR_HYPHEN_RE =
  /(?<![\p{L}\p{M}\d_])[A-Za-z]+(?:-[A-Za-z]+)*(?![\p{L}\p{M}\d_])/gu;

// Common English loanwords with diacritics so phrases like "Naïve color choice"
// are not mistaken for a non-English language in auto mode.
const ENGLISH_LOANWORD_DIACRITICS_RE =
  /\b(?:caf[eé]s?|na[iï]vel?y?|r[eé]sum[eé]s?|fianc[eé]e?s?|clich[eé]d?s?|fa[cç]ades?|jalape[nñ]os?|entr[eé]es?|d[eé]cor|touch[eé]|prot[eé]g[eé]s?|soign[eé]|co[oö]perate[ds]?|co[oö]perating)\b/giu;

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
  "my",
  "she",
  "he",
  "his",
  "her",
  "has",
  "had",
  "do",
  "does",
  "did",
  "two",
  "three",
  "four",
  "five",
  "cost",
  "hour",
  "hours",
  "very",
  "good",
  "great",
  "new",
  "big",
  "small",
  "some",
  "any",
  "all",
  "more",
  "most",
  "much",
  "many",
  "here",
  "now",
  "out",
  "up",
  "down",
  "over",
  "after",
  "before",
  "only",
  "also",
  "because",
  "really",
  "actually",
  "going",
  "getting",
  "looking",
  "working",
  "using",
  "don't",
  "it's",
  "we're",
  "i'm",
  "let's",
  "can't",
  "won't",
  "didn't",
  "doesn't",
  "isn't",
  "wasn't",
  "aren't",
  "haven't",
  "hasn't",
  "wouldn't",
  "couldn't",
  "shouldn't",
]);

// Strictly non-English Latin stopwords (excludes English words like per/pour/met/die/van/con).
const NON_ENGLISH_LATIN_STOPWORDS = new Set([
  // German
  "der",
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
  "mein",
  "meine",
  "dein",
  "im",
  "zum",
  "zur",
  "zwei",
  "drei",
  "neuer",
  "neue",
  "guter",
  "gute",
  "oder",
  "aber",
  "noch",
  "schon",
  // French
  "le",
  "la",
  "les",
  "des",
  "un",
  "une",
  "je",
  "mon",
  "ton",
  "son",
  "du",
  "au",
  "aux",
  "est",
  "avec",
  "dans",
  "sur",
  "pas",
  "nous",
  "vous",
  "très",
  "mais",
  "sont",
  "deux",
  "trois",
  "chez",
  "sans",
  "tout",
  "tous",
  "cette",
  "ce",
  // Spanish
  "el",
  "los",
  "las",
  "una",
  "mi",
  "tu",
  "su",
  "por",
  "para",
  "pero",
  "como",
  "está",
  "muy",
  "que",
  "del",
  "sin",
  "buen",
  "bueno",
  "este",
  "esta",
  "estos",
  "estas",
  "también",
  "uno",
  "dos",
  // Dutch
  "het",
  "een",
  "voor",
  "niet",
  "zijn",
  "mijn",
  "geen",
  "ons",
  "deze",
  "ook",
  "maar",
  // Italian
  "il",
  "gli",
  "della",
  "che",
  "non",
  "sono",
  "molto",
  "questo",
  "questa",
  "anche",
  "tutto",
  // Portuguese
  "uma",
  "não",
  "com",
  "dos",
  "muito",
  "sem",
  "isso",
  "mais",
  "mas",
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

// Standard prose hyphen suffixes for left-hand mapped words (e.g. "color-coded", "labor-intensive").
const PROSE_HYPHEN_SUFFIXES = new Set([
  "based",
  "blind",
  "coded",
  "driven",
  "field",
  "focused",
  "free",
  "friendly",
  "heavy",
  "intensive",
  "level",
  "light",
  "like",
  "line",
  "matched",
  "most",
  "oriented",
  "piece",
  "point",
  "proof",
  "rich",
  "safe",
  "scale",
  "side",
  "specific",
  "stage",
  "style",
  "themed",
  "toned",
  "wide",
  "wise",
]);

// Colour modifiers that allow converting hyphenated "-gray" -> "-grey" in prose
// without touching CSS tokens like "bg-gray" or "text-gray".
const GRAY_HYPHEN_PREFIXES = new Set([
  "ash",
  "blue",
  "charcoal",
  "cool",
  "dark",
  "green",
  "light",
  "mid",
  "non",
  "off",
  "pale",
  "silver",
  "slate",
  "soft",
  "warm",
]);

// Protected spans that must never be rewritten:
// 1. Fenced code blocks, 2. Inline code, 3. URLs (allowing balanced parens),
// 4. Emails, 5. File paths (leading ~/, ./, ../, /, C:\, multi-slash paths, or
//    1-slash paths ending in a file extension),
// 6. Identifiers with underscores, dots, or internal capitals.
const PROTECTED_SPAN_RE =
  /```[\s\S]*?```|`[^`\n]+`|https?:\/\/(?:[^\s<>()]+|\([^\s<>()]*\))+|www\.(?:[^\s<>()]+|\([^\s<>()]*\))+|\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b|(?:~\/|\.\.?\/|\/[\w.-]+\/|[A-Za-z]:\\)[^\s<>()]+|(?:^|(?<=[\s(["']))(?:[\w.-]+\/){2,}[\w.-]+|(?:^|(?<=[\s(["']))[\w.-]+\/[\w.-]+\.[A-Za-z0-9]{1,8}\b|\b[A-Za-z]+(?:_[A-Za-z0-9]+)+\b|\b[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Z][a-z]+[A-Z][A-Za-z0-9]*\b/g;

// Fixed multi-word phrases whose spelling never changes between US and UK English.
const FIXED_PRESERVED_PHRASES = ["rigor mortis"];

// --- Curated unambiguous US <-> UK spelling pairs ---
// Context-sensitive words (program/programme, check/cheque, practice/practise,
// license/licence, tire/tyre, curb/kerb, draft/draught, story/storey, bare meter/metre,
// micrometer, dialog, artifact, rigors) are intentionally excluded so prose/code/verbs
// are never corrupted; the LLM cleanup prompt handles those in context.

/** @type {Array<[string, string]>} */
const BIDIRECTIONAL_PAIRS = [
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
  ["colorblind", "colourblind"],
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
  ["multicolored", "multicoloured"],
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
  ["centerpiece", "centrepiece"],
  ["centerpieces", "centrepieces"],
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
  ["maneuverability", "manoeuvrability"],
  ["meager", "meagre"],
  ["miter", "mitre"],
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

  // Doubled -l- and -ll / -l
  ["appall", "appal"],
  ["appalls", "appals"],
  ["canceled", "cancelled"],
  ["canceling", "cancelling"],
  ["channeled", "channelled"],
  ["channeling", "channelling"],
  ["councilor", "councillor"],
  ["councilors", "councillors"],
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
  ["refueled", "refuelled"],
  ["refueling", "refuelling"],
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
  ["mislabeled", "mislabelled"],
  ["mislabeling", "mislabelling"],
  ["relabeled", "relabelled"],
  ["relabeling", "relabelling"],
  ["leveled", "levelled"],
  ["leveling", "levelling"],
  ["marshaled", "marshalled"],
  ["marshaling", "marshalling"],
  ["marveled", "marvelled"],
  ["marveling", "marvelling"],
  ["marvelous", "marvellous"],
  ["marvelously", "marvellously"],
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
  ["tranquilize", "tranquillise"],
  ["tranquilizes", "tranquillises"],
  ["tranquilized", "tranquillised"],
  ["tranquilizing", "tranquillising"],
  ["tranquilizer", "tranquilliser"],
  ["tranquilizers", "tranquillisers"],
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
  ["anesthetizes", "anaesthetises"],
  ["anesthetized", "anaesthetised"],
  ["anesthetizing", "anaesthetising"],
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

  // -yze / -yse (excluding plural-noun collisions analyses/catalyses/paralyses -> US_TO_UK_ONLY)
  ["analyze", "analyse"],
  ["analyzed", "analysed"],
  ["analyzing", "analysing"],
  ["analyzer", "analyser"],
  ["analyzers", "analysers"],
  ["reanalyze", "reanalyse"],
  ["reanalyzed", "reanalysed"],
  ["reanalyzing", "reanalysing"],
  ["catalyze", "catalyse"],
  ["catalyzed", "catalysed"],
  ["catalyzing", "catalysing"],
  ["paralyze", "paralyse"],
  ["paralyzed", "paralysed"],
  ["paralyzing", "paralysing"],

  // Organization derivatives & extra -ise forms
  ["disorganized", "disorganised"],
  ["organizational", "organisational"],
  ["organizationally", "organisationally"],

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
  ["mold", "mould"],
  ["molded", "moulded"],
  ["molding", "moulding"],
  ["molds", "moulds"],
  ["moldy", "mouldy"],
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
  ["smolder", "smoulder"],
  ["smoldered", "smouldered"],
  ["smoldering", "smouldering"],
  ["smolders", "smoulders"],
  ["specialty", "speciality"],
  ["specialties", "specialities"],
];

// One-way US -> UK pairs where the UK form is ALSO standard/valid in US English
// (e.g. plural nouns analyses/paralyses/catalyses, preferred US dialogue/monologue/glamour/archaeology).
/** @type {Array<[string, string]>} */
const US_TO_UK_ONLY_PAIRS = [
  ["analyzes", "analyses"],
  ["catalyzes", "catalyses"],
  ["paralyzes", "paralyses"],
  ["analog", "analogue"],
  ["analogs", "analogues"],
  ["catalog", "catalogue"],
  ["catalogs", "catalogues"],
  ["cataloged", "catalogued"],
  ["cataloging", "cataloguing"],
  ["epilog", "epilogue"],
  ["epilogs", "epilogues"],
  ["monolog", "monologue"],
  ["monologs", "monologues"],
  ["prologs", "prologues"],
  ["travelog", "travelogue"],
  ["travelogs", "travelogues"],
  ["glamor", "glamour"],
  ["ocher", "ochre"],
  ["archeology", "archaeology"],
  ["archeological", "archaeological"],
  ["archeologist", "archaeologist"],
  ["archeologists", "archaeologists"],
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
  "colon",
  "commercial",
  "compartmental",
  "computer",
  "conceptual",
  "container",
  "contextual",
  "criminal",
  "critic",
  "crystall",
  "custom",
  "decentral",
  "decolon",
  "dehuman",
  "democrat",
  "demon",
  "demoral",
  "deput",
  "desensit",
  "deserial",
  "destabil",
  "digit",
  "dramat",
  "econom",
  "editorial",
  "empath",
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
  "militar",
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
  "overemphas",
  "oxid",
  "parameter",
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
  "repriorit",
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
  "token",
  "traumat",
  "trivial",
  "unauthor",
  "underutil",
  "union",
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

for (const [us, uk] of BIDIRECTIONAL_PAIRS) {
  US_TO_UK.set(us, uk);
  UK_TO_US.set(uk, us);
}
for (const [us, uk] of US_TO_UK_ONLY_PAIRS) {
  US_TO_UK.set(us, uk);
}
for (const root of IZE_ROOTS) {
  for (const [usSuffix, ukSuffix] of IZE_SUFFIXES) {
    const us = root + usSuffix;
    const uk = root + ukSuffix;
    US_TO_UK.set(us, uk);
    UK_TO_US.set(uk, us);
  }
}

// Lowercase-only US -> UK pairs (avoids rewriting surnames like "Gray" or the language "Prolog").
const LOWERCASE_ONLY_US_TO_UK = new Map([
  ["gray", "grey"],
  ["grays", "greys"],
  ["prolog", "prologue"],
]);

/**
 * @param {string | null | undefined} value
 * @returns {EnglishVariantPreference}
 */
export function normalizeEnglishVariantPreference(value) {
  if (VALID_PREFERENCES.has(value)) return value;
  return "as-transcribed";
}

/**
 * Normalize an explicit English regional tag (e.g. "en-gb" / "en_GB" -> "en-GB").
 *
 * @param {string | null | undefined} language
 * @returns {string}
 */
function normalizeLanguageTag(language) {
  if (typeof language !== "string") return "";
  const trimmed = language.trim().replace(/_/g, "-");
  const lower = trimmed.toLowerCase();
  if (lower === "en-gb") return "en-GB";
  if (lower === "en-us") return "en-US";
  if (lower === "en") return "en";
  if (lower === "auto") return "auto";
  return trimmed;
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
  const normalized = spokenLanguages.map(normalizeLanguageTag);
  const hasGb = normalized.includes("en-GB");
  const hasUs = normalized.includes("en-US");
  if (hasGb && !hasUs) return "en-GB";
  if (hasUs && !hasGb) return "en-US";
  return null;
}

/**
 * Conservative heuristic for "auto" mode so non-English Latin sentences
 * (e.g. German "Der Dialog ist gut", French "C'est un centre commercial",
 * Spanish "Mi color favorito") are never rewritten by an English spelling preference.
 *
 * @param {string | null | undefined} text
 * @returns {boolean}
 */
export function isLikelyEnglishForSpelling(text) {
  if (!text || !ASCII_LETTER_RE.test(text)) return false;

  const normalized = text.toLowerCase().replaceAll("\u2019", "'");
  // Split French/Italian elisions (c'est, j'utilise, d'un, l'eau, qu'il) and
  // count each elision prefix as a non-English cue.
  let nonEnglishHits = 0;
  const withoutElisions = normalized.replace(
    /(?<![a-z\u00c0-\u024f])(?:qu|[cdjlmnst])'(?=[a-z\u00c0-\u024f])/g,
    () => {
      nonEnglishHits++;
      return " ";
    }
  );
  const words = withoutElisions.match(/[a-z\u00c0-\u024f]+(?:'[a-z]+)?/g);
  if (!words || words.length === 0) return false;

  let englishHits = 0;
  for (const word of words) {
    if (ENGLISH_STOPWORDS.has(word)) englishHits++;
    if (NON_ENGLISH_LATIN_STOPWORDS.has(word)) nonEnglishHits++;
  }

  if (nonEnglishHits > englishHits) return false;
  const strippedLoanwords = text.replace(ENGLISH_LOANWORD_DIACRITICS_RE, "");
  if (NON_ENGLISH_DIACRITIC_RE.test(strippedLoanwords) && englishHits === 0) return false;
  return true;
}

/**
 * Resolve the English spelling target from preferred language + auto-detect preference.
 *
 * Explicit en-GB / en-US always win. Bare "en" applies the variant preference directly.
 * Under "auto", omit `text` when no transcript exists yet and pass `text` at delivery.
 *
 * @param {string | null | undefined} preferredLanguage
 * @param {string | null | undefined} englishVariantPreference
 * @param {string | null | undefined} [text]
 * @returns {EnglishVariantTarget | null}
 */
export function resolveEnglishVariantTarget(preferredLanguage, englishVariantPreference, text) {
  const lang = normalizeLanguageTag(preferredLanguage);
  if (lang === "en-GB") return "en-GB";
  if (lang === "en-US") return "en-US";

  const preference = normalizeEnglishVariantPreference(englishVariantPreference);
  if (preference !== "en-GB" && preference !== "en-US") return null;

  if (lang === "en") return preference;

  if (!lang || lang === "auto") {
    if (text === undefined) return null;
    return isLikelyEnglishForSpelling(text) ? preference : null;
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

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function convertSegment(segment, target, preservedSingleLower) {
  const table = target === "en-GB" ? US_TO_UK : UK_TO_US;

  return segment.replace(UNICODE_WORD_OR_HYPHEN_RE, (token) => {
    const lowerToken = token.toLowerCase();
    if (preservedSingleLower.has(lowerToken)) return token;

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

    let nextLeft = left;
    let nextRight = right;

    if (PROSE_HYPHEN_PREFIXES.has(leftLower) && !preservedSingleLower.has(rightLower)) {
      const mappedRight = table.get(rightLower);
      if (mappedRight) nextRight = matchCasing(right, mappedRight);
    }
    if (
      target === "en-GB" &&
      right === "gray" &&
      GRAY_HYPHEN_PREFIXES.has(leftLower) &&
      !preservedSingleLower.has(rightLower)
    ) {
      nextRight = "grey";
    }
    if (PROSE_HYPHEN_SUFFIXES.has(rightLower) && !preservedSingleLower.has(leftLower)) {
      const mappedLeft = table.get(leftLower);
      if (mappedLeft) nextLeft = matchCasing(left, mappedLeft);
    }

    return nextLeft === left && nextRight === right ? token : `${nextLeft}-${nextRight}`;
  });
}

function collectProtectedSpans(text, multiWordPhrases) {
  /** @type {Array<[number, number]>} */
  const spans = [];

  for (const match of text.matchAll(PROTECTED_SPAN_RE)) {
    spans.push([match.index, match.index + match[0].length]);
  }

  if (multiWordPhrases.length > 0) {
    const pattern = multiWordPhrases
      .map((phrase) => escapeRegExp(phrase).replace(/\s+/g, "\\s+"))
      .join("|");
    const phraseRe = new RegExp(
      `(?<![\\p{L}\\p{M}\\d_])(?:${pattern})(?![\\p{L}\\p{M}\\d_])`,
      "giu"
    );
    for (const match of text.matchAll(phraseRe)) {
      spans.push([match.index, match.index + match[0].length]);
    }
  }

  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  /** @type {Array<[number, number]>} */
  const merged = [spans[0]];
  for (let i = 1; i < spans.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = spans[i];
    if (curr[0] <= prev[1]) {
      if (curr[1] > prev[1]) prev[1] = curr[1];
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

/**
 * Apply deterministic US <-> UK spelling conversion for unambiguous words.
 * Preserves casing, code/URLs/emails/paths/identifiers, and Custom Dictionary entries
 * (including multi-word phrases and snippet triggers).
 *
 * @param {string | null | undefined} text
 * @param {EnglishVariantTarget | null} target
 * @param {{ preserveWords?: readonly string[] }} [options]
 * @returns {string}
 */
export function applyEnglishSpelling(text, target, options = {}) {
  if (!text || !target || !ASCII_LETTER_RE.test(text)) return text || "";

  const preservedSingleLower = new Set();
  /** @type {string[]} */
  const multiWordPhrases = [...FIXED_PRESERVED_PHRASES];
  const seenPhrases = new Set(FIXED_PRESERVED_PHRASES);
  if (Array.isArray(options.preserveWords)) {
    for (const word of options.preserveWords) {
      if (typeof word !== "string") continue;
      const trimmed = word.trim();
      if (!trimmed) continue;
      if (/\s/.test(trimmed)) {
        const key = trimmed.toLowerCase().replace(/\s+/g, " ");
        if (!seenPhrases.has(key)) {
          seenPhrases.add(key);
          multiWordPhrases.push(trimmed);
        }
      } else {
        preservedSingleLower.add(trimmed.toLowerCase());
      }
    }
    multiWordPhrases.sort((a, b) => b.length - a.length);
  }

  const protectedSpans = collectProtectedSpans(text, multiWordPhrases);
  if (protectedSpans.length === 0) {
    return convertSegment(text, target, preservedSingleLower);
  }

  let output = "";
  let lastIndex = 0;
  for (const [start, end] of protectedSpans) {
    if (start > lastIndex) {
      output += convertSegment(text.slice(lastIndex, start), target, preservedSingleLower);
    }
    output += text.slice(start, end);
    lastIndex = end;
  }

  if (lastIndex < text.length) {
    output += convertSegment(text.slice(lastIndex), target, preservedSingleLower);
  }

  return output;
}
