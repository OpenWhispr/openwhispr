/**
 * English spelling variant helpers (British vs. American English).
 *
 * Mirrors chineseScript.js (#975): explicit en-GB always converts; under "auto"
 * or bare "en", the preference applies to English text without rewriting other
 * languages. Cleanup receives a spelling instruction, and delivery runs a
 * deterministic pass for unambiguous words (covering raw dictation when AI
 * cleanup is off as well as small models that miss a spelling).
 *
 * See #889.
 */

/** @typedef {"as-transcribed" | "en-GB" | "en-US"} EnglishVariantPreference */
/** @typedef {"en-GB" | "en-US"} EnglishVariantTarget */

const VALID_PREFERENCES = new Set(["as-transcribed", "en-GB", "en-US"]);

const WORD_RE = /(?<![\p{L}\p{M}\d_])[A-Za-z]+(?:-[A-Za-z]+)*(?![\p{L}\p{M}\d_]|-\d)/gu;
const PLAIN_WORD_RE = /^[A-Za-z]+(?:-[A-Za-z]+)*$/;
const HAS_ALNUM_RE = /[\p{L}\p{M}\d]/u;
const WORD_CHAR_START_RE = /^[\p{L}\p{M}\d_]/u;
const WORD_CHAR_END_RE = /[\p{L}\p{M}\d_]$/u;

const wordSet = (words) => new Set(words.trim().split(/\s+/));

// Function words that show which language a transcript is in. Words English shares
// with another language (is, was, we, he, for, have, will) are in neither list.
const ENGLISH_WORDS = wordSet(`
  the and that with you your this these those from they them their there then than what about which
  when where who why how if just know into could would should been were are can our my please need
  it its it's that's what's there's let's she his does did because only through without
  always never maybe really very good great looking using sorry think
`);
const ENGLISH_CONTRACTION_RE = /(?:n't|'(?:re|ve|ll|m|d))$/;
// Counted only in lower case, so names and acronyms (Los Angeles, EST, UN) don't count.
const OTHER_LANGUAGE_WORDS = wordSet(`
  der das und nicht ist ein eine mit für auf von ich wir sie auch sehr mein meine dein zum zur oder aber noch schon
  de que en es le la les des une je est avec dans sur pas nous vous très mais sont cette ce ou et du au
  el los las una por para pero como está muy del este esta
  het een voor niet zijn geen ook maar naar ik
  il gli della che sono molto questo anche
  uma não muito sem isso mas
  nie jest tak oraz lub się
  och att det som är inte ikke
`);
// French elision (j'utilise, d'eau, l'honneur) comes before a vowel or h, so c'mon isn't one.
const ELISION_RE = /^(?:qu|[cdjlmnst])'(?=[aeiouhàâéèêëîïôùû])/;

// Tailwind and CSS names; any other hyphenated word is prose ("call-center").
const CSS_NAME_RE =
  /^(?:(?:accent|align|auto|background|bg|border|caret|content|fill|flex|font|items|justify|object|outline|place|ring|self|stroke|text)-(?:[a-z]+-)*(?:capitalize|center|color|gray)|color-(?:mix|scheme))$/i;

// Where a sentence starts: the beginning, or after its end mark, but not after a title ("Dr.").
const SENTENCE_START_RE = /(?:^|[!?:…\n]|(?<!\b(?:Mr|Mrs|Ms|Dr|Prof|St))\.)[^\p{L}\p{N}]*$/u;
const CAPITALIZED_WORD_NEXT_RE = /^\s+\p{Lu}\p{Ll}/u;

// "Meter" is also a device (a parking meter), so it converts only as a measurement.
const METER_RE = /^meters?$/;
const MEASUREMENT_BEFORE_RE =
  /(?:\d|\b(?:two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|few|several|per|square|cubic))[\s-]+$/i;

// Protected spans that must never be rewritten:
// 1. Fenced code blocks, 2. Inline code, 3. URLs (allowing balanced parens),
// 4. Emails, 5. Double-dash CLI flags (--color=always, --color),
// 6. Paths (~/, ./, ../, /seg/, \\server\share, C:\, trailing-slash dirs,
//    bare domain + path, or relative paths ending in a file extension),
// 7. Identifiers (snake_case, dot.ident, camelCase, PascalCase).
const PROTECTED_SPAN_RE =
  /```[\s\S]*?```|`[^`\n]+`|https?:\/\/(?:[^\s<>()]+|\([^\s<>()]*\))+|www\.(?:[^\s<>()]+|\([^\s<>()]*\))+|(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b|(?:^|(?<=[\s(["']))--[A-Za-z][\w-]*(?:=[^\s<>()]+)?|(?:^|(?<=[\s(["']))(?:~\/|\.\.?\/|\/[\w.-]+\/|\\\\[\w.-]+\\|[A-Za-z]:\\)[^\s<>()]+|(?:^|(?<=[\s(["']))\/?[\w.-]+(?:\/[\w.-]+)+\/(?![\w.-])|(?:^|(?<=[\s(["']))[\w.-]+(?:\\[\w.-]+)+\\(?![\w.-])|\b[A-Za-z][\w-]*(?:\.[A-Za-z][\w-]*)+(?:\/[^\s<>()]+)|(?:^|(?<=[\s(["']))(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,8}\b|(?:^|(?<=[\s(["']))(?:[\w.-]+\\)+[\w.-]+\.[A-Za-z0-9]{1,8}\b|\b[A-Za-z]+(?:_[A-Za-z0-9]+)+\b|\b[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[A-Z][a-z]+[A-Z][A-Za-z0-9]*\b/g;

// Fixed multi-word phrases whose spelling never changes between US and UK English.
const FIXED_PRESERVED_PHRASES = ["rigor mortis"];

// --- Curated unambiguous US <-> UK spelling pairs ("us:uk") ---
// Context-sensitive words (program/programme, check/cheque, practice/practise,
// license/licence, tire/tyre, curb/kerb, draft/draught, story/storey, micrometer,
// dialog, artifact, rigors, fetus, specialty, airplane) are intentionally excluded
// so prose/code/verbs/clinical terms are never corrupted; cleanup handles context.
// openwhispr-api (lib/english-spelling-keys.ts) keeps a copy of every pair and root;
// the pinned hash in test/helpers/englishSpelling.test.js fails until both change.
const BIDIRECTIONAL_PAIR_SPEC = `
  armor:armour armored:armoured armoring:armouring armors:armours armory:armoury armories:armouries
  behavior:behaviour behaviors:behaviours behavioral:behavioural behaviorally:behaviourally behaviorism:behaviourism behaviorist:behaviourist behaviorists:behaviourists
  candor:candour clamor:clamour clamored:clamoured clamoring:clamouring clamors:clamours
  color:colour colored:coloured coloring:colouring colorings:colourings colors:colours colorblind:colourblind colorful:colourful colorfully:colourfully colorfulness:colourfulness colorless:colourless colorist:colourist colorists:colourists discolor:discolour discolored:discoloured discoloring:discolouring discolors:discolours multicolored:multicoloured recolor:recolour recolored:recoloured recoloring:recolouring recolors:recolours watercolor:watercolour watercolors:watercolours
  demeanor:demeanour demeanors:demeanours endeavor:endeavour endeavored:endeavoured endeavoring:endeavouring endeavors:endeavours
  favor:favour favored:favoured favoring:favouring favors:favours favorable:favourable favorably:favourably unfavorable:unfavourable unfavorably:unfavourably favorite:favourite favorites:favourites favoritism:favouritism disfavor:disfavour
  fervor:fervour flavor:flavour flavored:flavoured flavoring:flavouring flavorings:flavourings flavors:flavours flavorful:flavourful flavorless:flavourless
  harbor:harbour harbored:harboured harboring:harbouring harbors:harbours
  honor:honour honored:honoured honoring:honouring honors:honours honorable:honourable honorably:honourably dishonor:dishonour dishonored:dishonoured dishonoring:dishonouring dishonors:dishonours dishonorable:dishonourable
  humor:humour humored:humoured humoring:humouring humors:humours humorless:humourless
  labor:labour labored:laboured laboring:labouring labors:labours laborer:labourer laborers:labourers belabor:belabour belabored:belaboured belaboring:belabouring
  neighbor:neighbour neighbored:neighboured neighboring:neighbouring neighbors:neighbours neighborhood:neighbourhood neighborhoods:neighbourhoods neighborly:neighbourly
  odor:odour odors:odours odorless:odourless parlor:parlour parlors:parlours rancor:rancour rigor:rigour
  rumor:rumour rumored:rumoured rumoring:rumouring rumors:rumours savior:saviour saviors:saviours savor:savour savored:savoured savoring:savouring savors:savours savory:savoury
  splendor:splendour splendors:splendours succor:succour tumor:tumour tumors:tumours valor:valour vapor:vapour vapors:vapours vigor:vigour
  caliber:calibre calibers:calibres center:centre centered:centred centering:centring centers:centres centerpiece:centrepiece centerpieces:centrepieces epicenter:epicentre epicenters:epicentres recenter:recentre recentered:recentred recentering:recentring
  fiber:fibre fibers:fibres fiberglass:fibreglass luster:lustre maneuver:manoeuvre maneuvered:manoeuvred maneuvering:manoeuvring maneuvers:manoeuvres maneuverable:manoeuvrable maneuverability:manoeuvrability meager:meagre
  scepter:sceptre scepters:sceptres sepulcher:sepulchre somber:sombre theater:theatre theaters:theatres amphitheater:amphitheatre amphitheaters:amphitheatres
  meter:metre meters:metres kilometer:kilometre kilometers:kilometres centimeter:centimetre centimeters:centimetres millimeter:millimetre millimeters:millimetres nanometer:nanometre nanometers:nanometres
  liter:litre liters:litres milliliter:millilitre milliliters:millilitres centiliter:centilitre centiliters:centilitres deciliter:decilitre deciliters:decilitres
  defense:defence defenses:defences defenseless:defenceless offense:offence offenses:offences pretense:pretence pretenses:pretences
  appall:appal appalls:appals canceled:cancelled canceling:cancelling channeled:channelled channeling:channelling councilor:councillor councilors:councillors counseled:counselled counseling:counselling counselor:counsellor counselors:counsellors
  dialed:dialled dialing:dialling distill:distil distills:distils enroll:enrol enrolls:enrols enrollment:enrolment enrollments:enrolments enthrall:enthral enthralls:enthrals equaled:equalled equaling:equalling
  fueled:fuelled fueling:fuelling refueled:refuelled refueling:refuelling fulfill:fulfil fulfills:fulfils fulfillment:fulfilment funneled:funnelled funneling:funnelling initialed:initialled initialing:initialling
  installment:instalment installments:instalments instill:instil instills:instils jeweled:jewelled jeweler:jeweller jewelers:jewellers jewelry:jewellery
  labeled:labelled labeling:labelling mislabeled:mislabelled mislabeling:mislabelling relabeled:relabelled relabeling:relabelling leveled:levelled leveling:levelling marshaled:marshalled marshaling:marshalling
  marveled:marvelled marveling:marvelling marvelous:marvellous marvelously:marvellously modeled:modelled modeling:modelling modeler:modeller modelers:modellers paneled:panelled paneling:panelling pedaled:pedalled pedaling:pedalling
  quarreled:quarrelled quarreling:quarrelling remodeled:remodelled remodeling:remodelling rivaled:rivalled rivaling:rivalling shoveled:shovelled shoveling:shovelling signaled:signalled signaling:signalling skillful:skilful skillfully:skilfully
  spiraled:spiralled spiraling:spiralling totaled:totalled totaling:totalling tranquilize:tranquillise tranquilizes:tranquillises tranquilized:tranquillised tranquilizing:tranquillising tranquilizer:tranquilliser tranquilizers:tranquillisers
  traveled:travelled traveling:travelling traveler:traveller travelers:travellers tunneled:tunnelled tunneling:tunnelling unlabeled:unlabelled unraveled:unravelled unraveling:unravelling willful:wilful willfully:wilfully woolen:woollen woolens:woollens
  anemia:anaemia anemic:anaemic anesthesia:anaesthesia anesthetic:anaesthetic anesthetics:anaesthetics anesthesiologist:anaesthesiologist anesthesiologists:anaesthesiologists anesthetist:anaesthetist anesthetists:anaesthetists anesthetize:anaesthetise anesthetizes:anaesthetises anesthetized:anaesthetised anesthetizing:anaesthetising
  diarrhea:diarrhoea esophagus:oesophagus estrogen:oestrogen
  gynecology:gynaecology gynecological:gynaecological gynecologist:gynaecologist gynecologists:gynaecologists hematology:haematology hemoglobin:haemoglobin hemorrhage:haemorrhage hemorrhaged:haemorrhaged hemorrhaging:haemorrhaging hemorrhages:haemorrhages
  leukemia:leukaemia orthopedic:orthopaedic orthopedics:orthopaedics pediatric:paediatric pediatrician:paediatrician pediatricians:paediatricians pediatrics:paediatrics
  analyze:analyse analyzed:analysed analyzing:analysing analyzer:analyser analyzers:analysers reanalyze:reanalyse reanalyzed:reanalysed reanalyzing:reanalysing catalyze:catalyse catalyzed:catalysed catalyzing:catalysing paralyze:paralyse paralyzed:paralysed paralyzing:paralysing
  disorganize:disorganise disorganizes:disorganises disorganized:disorganised disorganizing:disorganising disorganization:disorganisation organizational:organisational organizationally:organisationally
  aging:ageing aluminum:aluminium checkbook:chequebook checkbooks:chequebooks cozy:cosy cozier:cosier coziest:cosiest cozily:cosily coziness:cosiness
  mold:mould molded:moulded molding:moulding molds:moulds moldy:mouldy mustache:moustache mustaches:moustaches pajama:pyjama pajamas:pyjamas plow:plough plowed:ploughed plowing:ploughing plows:ploughs
  practiced:practised practicing:practising skeptic:sceptic skeptics:sceptics skeptical:sceptical skeptically:sceptically skepticism:scepticism smolder:smoulder smoldered:smouldered smoldering:smouldering smolders:smoulders
`;

// One-way US -> UK pairs where the UK form is also valid/proper in US English
// (e.g. plural nouns analyses/paralyses, MITRE/Sabre/Spectre, grey/glamour/archaeology).
const US_TO_UK_ONLY_PAIR_SPEC = `
  analyzes:analyses catalyzes:catalyses paralyzes:paralyses
  analog:analogue analogs:analogues catalog:catalogue catalogs:catalogues cataloged:catalogued cataloging:cataloguing
  epilog:epilogue epilogs:epilogues monolog:monologue monologs:monologues prologs:prologues travelog:travelogue travelogs:travelogues
  glamor:glamour ocher:ochre miter:mitre saber:sabre sabers:sabres specter:spectre specters:spectres
  grayed:greyed graying:greying grayish:greyish grayscale:greyscale
  archeology:archaeology archeological:archaeological archeologist:archaeologist archeologists:archaeologists
  gray:grey grays:greys prolog:prologue
`;

// Capitalized, these are a surname and a programming language.
const LOWERCASE_ONLY = new Set(["gray", "grays", "prolog"]);

// Productive -ize / -ise verbs.
const IZE_ROOTS = `
  accessor acclimat actual agon alphabet amort anatom anonym antagon apolog appet author bapt brutal
  canon capital caramel categor central character civil colon commercial compartmental computer conceptual container contextual criminal critic crystall custom
  decentral decolon dehuman democrat demon demoral deodor deput desensit deserial destabil digit dramat
  econom editorial empath emphas energ equal eulog evangel external factor familiar fantas fertil fictional final formal fossil fratern
  galvan general glamor global harmon hospital human hypnot hypothes ideal idol immobil immortal immun incentiv industrial initial institutional internal international ion italic item
  jeopard legal legitim liberal local magnet marginal material maxim mechan memorial memor mesmer metabol militar minim mobil modern modular moistur monet monopol moral
  national natural neutral normal optim organ ostrac overemphas oxid parallel parameter pasteur patron penal personal philosoph plagiar polar politic polymer popular pressur priorit privat public pulver
  quant radical random rational real recogn reorgan repriorit revital revolution romantic
  sanit satir scandal scrutin sensational sensit serial social special stabil standard steril stigmat styl subsid summar symbol sympath synchron synthes systemat
  tantal tempor terror theor token traumat trivial unauthor uncategor underutil uninitial union unorgan unreal unrecogn urban util
  vandal vapor vector verbal victim virtual visual vital vocal vulcan weapon western
`
  .trim()
  .split(/\s+/);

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
export const US_TO_UK = new Map();
/** @type {Map<string, string>} */
const UK_TO_US = new Map();

const addPairs = (spec, maps) => {
  for (const entry of spec.trim().split(/\s+/)) {
    const [us, uk] = entry.split(":");
    US_TO_UK.set(us, uk);
    if (maps === "both") UK_TO_US.set(uk, us);
  }
};
addPairs(BIDIRECTIONAL_PAIR_SPEC, "both");
addPairs(US_TO_UK_ONLY_PAIR_SPEC);
for (const root of IZE_ROOTS) {
  for (const [usSuffix, ukSuffix] of IZE_SUFFIXES) {
    US_TO_UK.set(root + usSuffix, root + ukSuffix);
    UK_TO_US.set(root + ukSuffix, root + usSuffix);
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPhraseRegExp(phrase) {
  const escaped = escapeRegExp(phrase).replace(/\s+/g, "\\s+");
  const prefix = WORD_CHAR_START_RE.test(phrase) ? "(?<![\\p{L}\\p{M}\\d_])" : "";
  const suffix = WORD_CHAR_END_RE.test(phrase) ? "(?![\\p{L}\\p{M}\\d_])" : "";
  return new RegExp(`${prefix}${escaped}${suffix}`, "giu");
}

/**
 * @param {string | null | undefined} value
 * @returns {EnglishVariantPreference}
 */
export function normalizeEnglishVariantPreference(value) {
  if (VALID_PREFERENCES.has(value)) return value;
  return "as-transcribed";
}

function normalizeLanguageTag(language) {
  if (typeof language !== "string") return "";
  const trimmed = language.trim().replace(/_/g, "-");
  const lower = trimmed.toLowerCase();
  if (lower === "en-gb") return "en-GB";
  if (lower === "en-us") return "en-US";
  if (lower === "en" || lower === "english") return "en";
  if (lower === "auto") return "auto";
  return trimmed;
}

/**
 * Combine the app's effective output language with a provider-reported
 * detected language (e.g. OpenWhispr Cloud's `sttLanguage`).
 *
 * Explicit non-auto output languages always win; under "auto", a detected
 * English tag narrows output to "en" while a non-English tag suppresses
 * English spelling conversion.
 *
 * @param {string | null | undefined} effectiveOutputLanguage
 * @param {string | null | undefined} detectedLanguage
 * @returns {string}
 */
export function resolveDetectedEnglishOutputLanguage(effectiveOutputLanguage, detectedLanguage) {
  const effective = normalizeLanguageTag(effectiveOutputLanguage);
  if (effective && effective !== "auto") return effective;

  const detected = normalizeLanguageTag(detectedLanguage);
  if (!detected || detected === "auto") return effective || "auto";
  const detectedLower = detected.toLowerCase();
  if (detectedLower === "en" || detectedLower.startsWith("en-")) return "en";
  return detected;
}

function countLanguageWords(text) {
  let english = 0;
  let other = 0;
  for (const [word] of text.replaceAll("’", "'").matchAll(/\p{L}+(?:'\p{L}+)?/gu)) {
    const lower = word.toLowerCase();
    if (word === "I" || ENGLISH_WORDS.has(lower) || ENGLISH_CONTRACTION_RE.test(lower)) english++;
    else if (OTHER_LANGUAGE_WORDS.has(word) || ELISION_RE.test(word)) other++;
  }
  return { english, other };
}

/**
 * Resolve the English spelling target from preferred language + auto-detect preference.
 *
 * en-GB, and "en" from a provider that detected English, convert unless the text
 * reads as another language. "auto" needs the text itself to show it is English,
 * so a short phrase that shows neither ("Siempre a favor") stays as transcribed.
 * en-US stays as transcribed too: it was labelled plain "English" before variants
 * existed, so it doesn't say which spelling the user wants.
 *
 * @param {string | null | undefined} preferredLanguage
 * @param {string | null | undefined} englishVariantPreference
 * @param {string} text
 * @returns {EnglishVariantTarget | null}
 */
export function resolveEnglishVariantTarget(preferredLanguage, englishVariantPreference, text) {
  const lang = normalizeLanguageTag(preferredLanguage);
  const isAuto = !lang || lang === "auto";
  if (!isAuto && lang !== "en" && lang !== "en-GB") return null;

  const target =
    lang === "en-GB" ? lang : normalizeEnglishVariantPreference(englishVariantPreference);
  if (target === "as-transcribed") return null;

  const { english, other } = countLanguageWords(text);
  return english > other || (!isAuto && english === other) ? target : null;
}

function matchCasing(source, replacement) {
  if (source === source.toLowerCase()) return replacement;
  if (source === source.toUpperCase()) return replacement.toUpperCase();
  if (source[0] === source[0].toUpperCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

// A capitalized word inside a sentence, or before another one, is usually part of a
// name (Pearl Harbor, Under Armour, the Labour Party), so it keeps its spelling.
function isLikelyName(text, word, offset) {
  return (
    word !== word.toUpperCase() &&
    (!SENTENCE_START_RE.test(text.slice(0, offset)) ||
      CAPITALIZED_WORD_NEXT_RE.test(text.slice(offset + word.length)))
  );
}

function convertWord(text, word, offset, target) {
  const lower = word.toLowerCase();
  const mapped = (target === "en-GB" ? US_TO_UK : UK_TO_US).get(lower);
  if (!mapped) return word;
  if (word !== lower && (LOWERCASE_ONLY.has(lower) || isLikelyName(text, word, offset))) {
    return word;
  }
  if (METER_RE.test(lower) && !MEASUREMENT_BEFORE_RE.test(text.slice(0, offset))) return word;
  return matchCasing(word, mapped);
}

/**
 * Apply deterministic US <-> UK spelling conversion for unambiguous words.
 * Preserves casing, names, code/URLs/emails/paths/identifiers, and Custom Dictionary
 * entries (including multi-word phrases and snippet triggers).
 *
 * @param {string} text
 * @param {EnglishVariantTarget} target
 * @param {{ preserveWords?: readonly string[] }} [options]
 * @returns {string}
 */
export function applyEnglishSpelling(text, target, { preserveWords = [] } = {}) {
  const preserved = new Set();
  const protectedRes = [PROTECTED_SPAN_RE, ...FIXED_PRESERVED_PHRASES.map(buildPhraseRegExp)];
  for (const entry of preserveWords) {
    const phrase = entry.trim();
    if (PLAIN_WORD_RE.test(phrase)) preserved.add(phrase.toLowerCase());
    else if (HAS_ALNUM_RE.test(phrase)) protectedRes.push(buildPhraseRegExp(phrase));
  }
  const protectedSpans = protectedRes.flatMap((re) =>
    Array.from(text.matchAll(re), (match) => [match.index, match.index + match[0].length])
  );

  return text.replace(WORD_RE, (token, offset) => {
    if (preserved.has(token.toLowerCase()) || CSS_NAME_RE.test(token)) return token;
    let partOffset = offset;
    const converted = token
      .split("-")
      .map((part) => {
        const start = partOffset;
        partOffset += part.length + 1;
        return preserved.has(part.toLowerCase()) ? part : convertWord(text, part, start, target);
      })
      .join("-");
    if (converted === token) return token;
    const end = offset + token.length;
    return protectedSpans.some(([from, to]) => offset < to && end > from) ? token : converted;
  });
}
