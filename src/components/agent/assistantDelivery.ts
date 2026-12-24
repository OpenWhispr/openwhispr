import { isVoiceStopCommand } from "../../helpers/desktop/voiceStop.mjs";

// "other" leaves ordinary command handling available (e.g. Open Calculator).
// Both "other" and "panel" keep the answer in the panel.
export type AssistantIntent = "panel" | "draft" | "insert" | "edit" | "other";

const GREETING_PREFIX =
  /^(?:(?:hey|hi|hello|ok|okay|alright|so|well|actually|sorry|excuse me|um|uh|hmm|oh|ah|wait|quick question|real quick)[,:\s]+)+(?=\S)/;
const POLITE_PREFIX = /^(?:please,? )?(?:(?:can|could|would|will) you )?(?:please,? )?/;
const TRAILING_PLEASE = /(?:,?\s+please)+$/;

const EDIT_OPTIONAL_PREFIX = "(?:just |go ahead and )?";
const EDIT_PRONOUN_TARGET =
  "(?:(?:this|that)(?=$|[.,;:!?]| (?:to|into|in|as|for|with|without|up|down|out|more|less|so|and|but|please|now|better|shorter|longer|simpler|cleaner|clearer|concise|formal|casual|polite|friendly|professional|brief|plain|sound|[a-z]+ly)\\b)|it\\b)";
const EDIT_NOUN =
  "(?:selection|selected text|highlighted text|text|message|email|reply|paragraph|sentence|sentences|draft|line|lines|copy|intro|introduction|section|excerpt|snippet|writing|typos|grammar|spelling|punctuation|tone)";
const EDIT_NOUN_TARGET = `(?:(?:the |this |that |my )?${EDIT_NOUN}\\b)`;
const EDIT_TARGET = `(?:${EDIT_PRONOUN_TARGET}|${EDIT_NOUN_TARGET})`;
const EDIT_VERBS =
  "(?:rewrite|rephrase|revise|edit|replace|correct|fix|polish|improve|shorten|lengthen|expand|elaborate|translate|format|reformat|simplify|proofread|reword|change|summarize|tighten|trim|condense|refine|paraphrase|reorganize|restructure|capitalize|clean up|tidy up|fix up|touch up|spruce up|tighten up|grammar[- ]check|spell[- ]check)";
const BARE_EDIT_VERBS =
  "(?:rewrite|rephrase|revise|proofread|polish|summarize|shorten|simplify|condense|tighten|refine|paraphrase|reformat|clean up|tidy up|fix up|touch up|spruce up|tighten up)";
const EDITED_VERSION_ADJ =
  "(?:cleaned[- ]?up|cleaner|clean|edited|revised|updated|rewritten|rephrased|polished|improved|fixed|corrected|shortened|shorter|longer|expanded|condensed|tightened|refined|simplified|formatted|reformatted|translated|proofread|paraphrased|summarized)";
const NON_SELECTION_ITEM_QUALIFIER = /\b(?:note|email|message|draft|reply) (?:from|about)\b/;
const COMPOUND_DESKTOP_ACTION =
  /\band (?:open|launch|click|press|scroll|switch to|focus|close|quit)\b/;

const EDIT_COMMAND = new RegExp(
  `^${EDIT_OPTIONAL_PREFIX}(?:${EDIT_VERBS} ${EDIT_TARGET}|(?:clean|tidy|fix|touch|spruce|tighten) (?:this|that|it) up\\b|${BARE_EDIT_VERBS}(?:$| (?:in|into|as|to|more|less|without|with|for|better|shorter|longer|everything|all(?: the)? (?:typos|grammar|spelling|mistakes|errors)|[a-z]+ly)\\b)|(?:paste|insert|put) (?:the |a )?${EDITED_VERSION_ADJ} (?:version|copy|text|draft|reply|message|paragraph|sentence)(?: of (?:this|that|it|${EDIT_NOUN_TARGET}))?\\b|write (?:the |a )?${EDITED_VERSION_ADJ} (?:version|copy) of (?:this|that|it|${EDIT_NOUN_TARGET})\\b|translate (?:${EDIT_TARGET} )?(?:to|into) \\S+|(?:turn|convert) (?:${EDIT_TARGET} )?(?:to|into) \\S+|put ${EDIT_TARGET} (?:to|into|in) (?:bullet points|a (?:bulleted |numbered )?list|title case|uppercase|lowercase|plain text|markdown|a table)\\b)`
);
const STYLE_DEGREE = "(?:(?:a (?:bit|little|tad)|slightly|much|way|far|even) )?(?:more |less )?";
const STYLE_ADJECTIVES =
  "(?:formal|casual|professional|concise|polite|friendly|clear|shorter|longer|clearer|friendlier|warmer|punchier|simpler|brief|briefer|direct|stronger|softer|natural|readable|crisp|clean|cleaner|tighter|smoother|polished|better|short|long|simple|plain|wordy|uppercase|lowercase|title case|bulleted|a (?:bulleted |numbered )?list|bullet points)";
const STYLE_TARGET = `(?:this|that|it|${EDIT_NOUN_TARGET})`;
const STYLE_COMMAND = new RegExp(
  `^${EDIT_OPTIONAL_PREFIX}(?:make ${STYLE_TARGET} (?:(?:sound )?${STYLE_DEGREE}${STYLE_ADJECTIVES}|sound like (?:an? )?\\S+)|sound ${STYLE_DEGREE}${STYLE_ADJECTIVES})\\b`
);

const ES_POLITE =
  "(?:por favor,?\\s+)?¿?(?:(?:me\\s+)?(?:puedes|podr[ií]as)\\s+)?(?:por favor,?\\s+)?";
const ES_TARGET =
  "(?:esto|eso|(?:el |este |ese |mi |la |esta |esa )?(?:texto|mensaje|correo|p[aá]rrafo|frase|oraci[oó]n|borrador|selecci[oó]n))";
const ES_EDIT = `${ES_POLITE}(?:(?:reescribe|reescribir|reformula(?:r)?|pule|pulir|corrige|corregir|traduce|traducir|acorta(?:r|lo|la)?|simplifica(?:r|lo|la)?|formatea(?:r|lo|la)?|refina(?:r|lo|la)?|edita(?:r|lo|la)?|mejora(?:r|lo|la)?|haz(?:lo|la| esto| eso)|(?:l[ií]mpia|arr[eé]gla|c[aá]mbia|rev[ií]sa|ord[eé]na|res[uú]me)(?:lo|la))(?!\\p{L})|(?:limpia(?:r)?|arregla(?:r)?|revisa(?:r)?|ordena(?:r)?|cambia(?:r)?|resume|resumir|convierte|convertir) ${ES_TARGET}(?!\\p{L}))`;

const FR_POLITE =
  "(?:s['’]il (?:vous|te) pla[iî]t,?\\s+)?(?:(?:est-ce que (?:tu peux|vous pouvez)|peux[- ]tu|pouvez[- ]vous|pourrais[- ]tu|pourriez[- ]vous|tu peux|vous pouvez)\\s+)?(?:s['’]il (?:vous|te) pla[iî]t,?\\s+)?";
const FR_TARGET =
  "(?:ça|ceci|cela|(?:le |ce |cette |mon |ma |la )?(?:texte|message|e-mail|mail|paragraphe|phrase|brouillon|s[eé]lection))";
const FR_EDIT = `${FR_POLITE}(?:(?:corrige(?:z|r)?|reformule(?:z|r)?|réécris|réécrivez|réécrire|résume(?:z|r)?|traduis(?:ez)?|traduire|rend(?:s|ez)[- ](?:le|la|ça|ce|cette|le texte)|améliore(?:z|r)?|peaufine(?:z|r)?|raccourcis(?:sez)?|raccourcir|simplifie(?:z|r)?|formate(?:z|r)?|édite(?:z|r)?|mets[- ](?:le|la|ça) en forme|remets en forme)(?!\\p{L})|(?:netto(?:ie|yez|yer)|modifie(?:z|r)?) ${FR_TARGET}(?!\\p{L}))`;

const DE_TARGET =
  "(?:das|dies|es|(?:den |diesen |meinen |die |diese |meine |das |dieses |mein )(?:markierten? |ausgewählten? )?(?:text|absatz|satz|entwurf|nachricht|e-mail))";
const DE_STYLE =
  "(?:kürzer|länger|formeller|lockerer|freundlicher|klarer|einfacher|professioneller|höflicher|prägnanter|besser|sauberer|ordentlicher|verständlicher)";
const DE_EDIT = `(?:(?:bitte,?\\s+)?(?:(?:bereinige(?:n)?|säubere(?:n)?|korrigiere(?:n)?|verbessere(?:n)?|überarbeite(?:n)?|übersetze(?:n)?|kürze(?:n)?|vereinfache(?:n)?|formatiere(?:n)?|poliere(?:n)?|glätte(?:n)?)(?!\\p{L})|(?:räume?|schreib(?:e|en)?|formuliere?|fasse?) ${DE_TARGET} (?:auf|um|zusammen)(?!\\p{L})|mach(?:e|en)? ${DE_TARGET} (?:bitte )?(?:etwas |ein bisschen |viel )?${DE_STYLE}(?!\\p{L}))|(?:kannst du|können sie|könntest du|könnten sie) (?:bitte )?${DE_TARGET} (?:(?:(?!\\bnicht\\b).){0,40}\\s)?(?:bereinigen|säubern|aufräumen|korrigieren|verbessern|überarbeiten|umschreiben|umformulieren|übersetzen|zusammenfassen|kürzen|vereinfachen|formatieren|polieren|glätten|${DE_STYLE} machen)(?:,?\\s+bitte)?$)`;

const IT_POLITE = "(?:per favore,?\\s+)?(?:(?:puoi|potresti)\\s+)?(?:per favore,?\\s+)?";
const IT_TARGET =
  "(?:questo|quello|questa|quella|(?:il |questo |quel |mio |la |questa |quella |mia )?(?:testo|messaggio|e-mail|paragrafo|frase|bozza|selezione))";
const IT_EDIT = `${IT_POLITE}(?:(?:correggi|correggere|migliora(?:re)?|riscrivi|riscrivere|riformula(?:re)?|riassumi|riassumere|traduci|tradurre|accorcia(?:re)?|semplifica(?:re)?|formatta(?:re)?|rifinisci|rendi(?:lo|la)?)(?!\\p{L})|(?:pulisci|pulire|sistema(?:re)?) ${IT_TARGET}(?!\\p{L}))`;

const PT_POLITE =
  "(?:por favor,?\\s+)?(?:(?:voc[eê] pode|voc[eê] poderia|pode|podes|poderia)\\s+)?(?:por favor,?\\s+)?";
const PT_TARGET =
  "(?:isto|isso|(?:o |este |esse |meu |a |esta |essa |minha )?(?:texto|mensagem|e-mail|par[aá]grafo|frase|rascunho|sele[cç][aã]o))";
const PT_STYLE =
  "(?:formal|informal|casual|curt[oa]|long[oa]|clar[oa]|simples|diret[oa]|educad[oa]|profissional|concis[oa]|natural|limp[oa]|melhor)";
const PT_EDIT = `${PT_POLITE}(?:(?:corrija|corrigir|melhore|melhora|melhorar|reescreva|reescreve|reescrever|reformule|reformular|resuma|resumir|traduza|traduz|traduzir|encurte|encurta|simplifique|simplifica|formate|formata|edite|edita)(?!\\p{L})|(?:limpe|limpa|limpar|revise|revisa|revisar) ${PT_TARGET}(?!\\p{L})|(?:deixe|deixa|deixar|torne|torna|tornar) ${PT_TARGET} (?:mais |menos )?${PT_STYLE}(?!\\p{L}))`;

const RU_POLITE = "(?:пожалуйста,?\\s+)?(?:(?:можешь|можете)\\s+)?(?:пожалуйста,?\\s+)?";
const RU_TARGET =
  "(?:это|этот|эту|(?:этот |выделенный )?(?:текст|абзац|сообщение|письмо|фрагмент|предложение))";
const RU_STYLE =
  "(?:короче|длиннее|проще|формальнее|вежливее|лучше|яснее|чище|понятнее|более |менее )";
const RU_EDIT = `${RU_POLITE}(?:(?:почисти(?:ть)?|причеши|поправь|поправить|исправь(?:те)?|исправить|улучши(?:те|ть)?|перепиши(?:те)?|переписать|переформулируй(?:те)?|переформулировать|переведи(?:те)?|перевести|сократи(?:те|ть)?|упрости(?:те|ть)?|отредактируй(?:те)?|отредактировать|отформатируй(?:те)?|отформатировать)(?!\\p{L})|очисти(?:ть)? ${RU_TARGET}(?!\\p{L})|(?:сделай(?:те)?|сделать) ${RU_TARGET} ${RU_STYLE})`;

const UK_POLITE = "(?:будь ласка,?\\s+)?(?:(?:можеш|можете)\\s+)?(?:будь ласка,?\\s+)?";
const UK_TARGET =
  "(?:це|цей|цю|(?:цей |виділений )?(?:текст|абзац|повідомлення|лист|фрагмент|речення))";
const UK_STYLE =
  "(?:коротше|коротшим|довше|довшим|простіше|формальніше|ввічливіше|краще|ясніше|чистіше|зрозуміліше|більш |менш )";
const UK_EDIT = `${UK_POLITE}(?:(?:почисть(?:те)?|почистити|виправ(?:те)?|виправити|покращ(?:те|ити)?|поліпш(?:те|ити)?|перепиш(?:и|іть|ати)|переформулюй(?:те)?|переформулювати|переклад(?:и|іть|ати)|скорот(?:и|іть|ити)|спрост(?:и|іть|ити)|відредагуй(?:те)?|відредагувати|відформатуй(?:те)?|відформатувати)(?!\\p{L})|(?:очисть(?:те)?|очистити) ${UK_TARGET}(?!\\p{L})|(?:зроб(?:и|іть)|зробити) ${UK_TARGET} ${UK_STYLE})`;

const AR_TARGET = "(?:هذا|هذه|(?:هذا |هذه )?(?:النص|الفقرة|الجملة|الرسالة|المكتوب|المحدد))";
const AR_EDIT = `(?:(?:(?:من فضلك|لو سمحت)[،,]?\\s+)?(?:(?:نقح|نسق|صحح|أعد صياغة|اعد صياغة|أعد كتابة|اعد كتابة|ترجم|لخّص|لخص|اختصر|بسّط|بسط|اجعل ${AR_TARGET})(?!\\p{L})|(?:نظف|رتب|حسّن|حسن|عدّل|عدل) ${AR_TARGET}(?!\\p{L}))|(?:هل يمكنك(?:\\s+أن)?|ممكن)\\s+(?:تنظيف|تصحيح|تحسين|تعديل|تلخيص|ترجمة|اختصار|تبسيط|تنسيق|تنقيح|إعادة صياغة|اعادة صياغة|إعادة كتابة|اعادة كتابة|تنظف|تصحح|تحسن|تعدل|تلخص|تترجم|تختصر|تبسط|ترتب|تعيد صياغة|تعيد كتابة|نظف|صحح|حسن|ترجم|لخص|اختصر)(?!\\p{L}))`;

const JA_PREFIX =
  "(?:(?:お願いします[、,]?|ちょっと)\\s*)?(?:(?:これを|それを|この(?:テキスト|文章|メッセージ|メール)?を|(?:選択|ハイライト)(?:した|された)(?:テキスト|部分|文章)を|誤字を|文法を|英語に|日本語に|もっと)\\s*)?";
const JA_REQUEST_END = "(?:(?:て)?(?:ください|くれますか|もらえますか|いただけますか))?";
const JA_EDIT = `(?!.*(?:説明|解説|教えて|とは何|いいですか|でしょうか))${JA_PREFIX}(?:きれいにして|綺麗にして|整えて|整形して|ブラッシュアップして?|校正して|修正して|直して|書き直して|言い換えて|リライトして?|短くして|簡潔にして|わかりやすくして|分かりやすくして|丁寧にして|カジュアルにして|翻訳して|訳して|要約して|まとめて)${JA_REQUEST_END}$`;

const ZH_POLITE = "(?:请|請|麻烦|麻煩|能不能|可以)?(?:帮我|幫我)?";
const ZH_TARGET =
  "(?:这|這|那|选中|選中|高亮|上述|文字|文本|句子|段落|内容|內容|话|話|邮件|郵件|消息)";
const ZH_BA_PREFIX = `把${ZH_TARGET}.{0,12}`;
const ZH_UNAMBIGUOUS =
  "(?:润色|潤色|修饰|修飾|校对|校對|精简|精簡|缩短|縮短|简化|簡化|排版|改写|改寫|重写|重寫|改得更|变得更|變得更|改短|改长|改長)";
const ZH_SCOPED = "(?:清理|整理|优化|優化|修改|修正|格式化|翻译|翻譯|总结|總結)";
const ZH_EDIT = `(?!.*(?:什么|什麼|怎么|怎麼|如何))${ZH_POLITE}(?:(?:${ZH_BA_PREFIX})?(?:${ZH_UNAMBIGUOUS}|${ZH_SCOPED}(?=.*${ZH_TARGET}))|${ZH_BA_PREFIX}${ZH_SCOPED})`;

const LOCALIZED_EDIT_COMMAND = new RegExp(
  `^(?:${[ES_EDIT, FR_EDIT, DE_EDIT, IT_EDIT, PT_EDIT, RU_EDIT, UK_EDIT, AR_EDIT, JA_EDIT, ZH_EDIT].join("|")})`,
  "u"
);

const DESTINATION =
  /(?:^| )(?:here|at (?:the |my |this )?(?:cursor|caret|insertion point)|(?:in|into) (?:this|the (?:current|focused|active)) (?:field|text box|box|document|input|composer|editor|email|message|note|chat))$/;
const EXTERNAL_TARGET_CLAUSE =
  /\b(?:(?:in|into) (?:(?:a|the|my) )?(?:(?:search|subject|body|address|message|chat|comment|title|name|input) (?:field|box|bar|area)|textedit|slack|notion|chrome|google chrome|safari|notes|apple notes|cursor|codex|claude(?: code)?|chatgpt|gemini|terminal|iterm2?|ghostty|warp|vscode|vs code|visual studio code|editor|browser|finder|mail|outlook|messages|discord|teams|linear|window|app)|on (?:the )?(?:(?:search|address|message|input) (?:field|box|bar)|screen))\b/;
const NON_PLACEMENT_WRITE_CONTEXT =
  /\b(?:about|saying|asking|explaining|how|why|what|where|whether|which|who|using|living|working|happening|happened|the word|script|code|function|program|poem|story|essay|tutorial|article|post)\b|\S+\s+that\b/;
const PHRASAL_PUT = /^(?:together|off|up|down|out|on|away|back|forth|forward)\b/;

const DIRECT_ACTION_LEAD =
  /^(?:open|launch|click|double[- ]click|right[- ]click|tap|scroll|press|switch to|focus|send|share|forward|pass|hand off|copy|ask|tell (?!me\b)|message|prompt|have \S+ (?:review|check|fix|explain|summarize|write|draft|answer|look)|take a screenshot and (?:send|share|forward|pass|hand off))\b/;
const SCREEN_OR_ROUTINE_QUERY =
  /^(?:what(?:'s|’s| is) (?:on (?:my |the )?screen|in this window)|what (?:saved )?(?:desktop )?routines? do i have)\b/;
const COMPOUND_DESKTOP_COMMAND =
  /[.!?]\s+(?:please,? )?(?:open|launch|click|press|scroll|switch to|focus|send|share|forward|hand off)\b/;

const FRENCH_COMMENT_QUESTION =
  "comment (?:est-ce|puis-je|peux-tu|peut-on|fait-on|faut-il|dit-on|ça\\b|je |tu |nous |vous |se |s['’]|on (?:fait|peut|cr[eé]e|ouvre|trouve|active|d[eé]sactive|change|utilise|lance|met|va)\\b|(?:faire|cr[eé]er|ouvrir|trouver|activer|d[eé]sactiver|changer|utiliser|configurer|d[eé]marrer|lancer|ajouter|supprimer|modifier|envoyer|partager|aller|acc[eé]der|passer|fermer|mettre|voir|afficher|marche|fonctionne|va)\\b)";

const ENGLISH_QUESTION_LEAD =
  /^(?:how|what|where|when|why|who|which|should|explain|describe|tell me|show me how|walk me through|thanks?|thank you)\b/;
const ENGLISH_INFO_LEAD =
  /^(?:i (?:want|need) to know|i(?:'m|’m| am) curious\b|let me know\b|help me understand|give me (?:instructions|(?:a |an |some )?(?:summary|overview|explanation|breakdown|list|ideas?|examples?|tips|advice|quick (?:summary|overview|explanation|recap))\b)|compare\b|list (?!running |open |active |(?:my )?(?:saved )?(?:desktop )?routines?\b|(?:the )?(?:open |running |active )?(?:apps?|applications?|windows?|tabs?)\b)|check (?:the )?(?:weather|forecast|temperature|time|date|news|stock(?:s| price)?|scores?)\b|any idea (?:how|what|where|when|why|whether|if))/;
const ENGLISH_AUX_QUESTION =
  /^(?:is|are|was|were|do|does|did|has|have (?:i|we|you|they)|had|will|can|could|would|may|am|should)\b/;
const LOCALIZED_QUESTION_LEAD = new RegExp(
  `^(?:(?:cómo|como|qué|que|dónde|donde|cuándo|cuando|por qué|por que|quién|quien|cuál|cual|explica|dime|gracias|quoi|qu['’]est-ce|est-ce que|où|ou|quand|pourquoi|qui|quel(?:le)?s?|explique|dis[- ]moi|merci|wie|was|wo|wann|warum|wer|welche[rsmn]?|ist das|erklär(?:e|en)?|danke|come|cosa|che cosa|dove|perché|perche|chi|quale|spiega|grazie|o que|onde|obrigad[oa]|как|что|где|когда|почему|кто|какой|это правильно|объясни|спасибо|як|що|де|коли|чому|хто|це правильно|дякую|كيف|ماذا|أين|متى|لماذا|هل|شكرا|شكراً|wat betekent)(?!\\p{L})|${FRENCH_COMMENT_QUESTION}|怎么|怎麼|如何|什么|什麼|为什么|為什麼|哪里|哪裡|谢谢|謝謝|どう|何|なぜ|どこ|ありがとう)|(?:什么|什麼|무슨 뜻|뭐야|क्या मतलब)|ですか$`,
  "u"
);
const LOCALIZED_DRAFT_LEAD =
  /^(?:(?:escribe|redacta|borrador|rédigez?|écris|écrivez|schreib(?:e|en)?|verfasse?|scrivi|escreva|напиши|составь|склади|اكتب)(?!\p{L})|書いて|下書き|写一|寫一)|を書いて$/u;
const LOCALIZED_INSERT_COMMAND =
  /^(?:(?:pon(?:lo|la)?|pega(?:lo|la)?|inserta(?:lo|la)?|escribe)(?:\s+.+)?\s+(?:aqu[ií]|en el cursor)(?:,?\s+por favor)?|(?:mets|colle|ins[eè]re|[eé]cris)(?:\s+.+)?\s+ici(?:,?\s+s['’]il (?:vous|te) pla[iî]t)?|(?:f[uü]g(?:e|en)?|setz(?:e|en)?|schreib(?:e|en)?)(?:\s+.+)?\s+hier(?:\s+(?:ein|hin))?(?:,?\s+bitte)?|(?:(?:これを|それを|答えを|返事を)\s*)?ここに(?:入力|貼|挿入|書).*|(?:把.+?)?(?:粘贴|粘貼|插入|输入|輸入|写|寫|放)(?:到|在)(?:这里|這裡|这儿|這兒).*)$/u;

const GUIDE_GUIDANCE_REQUEST = new RegExp(
  `^(?:how (?:do|can|could|should|would) (?:i|we)|show me how|walk me through|where (?:is|are|do i find)|help me find|which (?:button|menu|tab|icon|option|setting)|what button|give me instructions|in (?:\\S+,?\\s+){1,4}how (?:do|can|could|should|would) (?:i|we)\\b|(?:can|could) i (?:start|create|open|find|change|enable|disable|switch|toggle)|¿?cómo |${FRENCH_COMMENT_QUESTION}|wie |come |como |как |як |怎么|怎麼|どう|كيف )`,
  "u"
);

const HANDOFF_FOLLOWUP_CANCEL =
  /^(?:(?:(?:no|nope|nah)[,:\s]+)?(?:cancel|stop|abort|never ?mind|forget (?:it|that|this)|skip (?:it|that|this)|just answer|keep it|stay here)\b|(?:no|nope|nah)(?:,?\s+(?:thanks?|thank you|please|i['’]m good|it['’]s (?:ok|okay|fine)|that['’]s (?:ok|okay|fine|all)))?$|(?:don['’]t|do not)$|wait(?: a (?:sec|second|moment|minute))?$)|\b(?:don['’]t|do not|never) (?:send|share|forward|pass|hand off|paste|bother|do (?:it|that))\b/;
const UNRELATED_ACTION_LEAD =
  /^(?:open|launch|click|double[- ]click|right[- ]click|tap|scroll|press|switch to|focus|close|quit|minimize|maximize|search|find|run|type|paste|insert|write|draft|compose|rewrite|edit)\b/;

const PLACEMENT_AMBIGUOUS =
  /\b(?:if|maybe|perhaps|whether|instead|unless|not|never|don['’]t|do not|without|or)\b|[.!?] |\b(?:and|then) (?:send|submit|post|publish|press)\b/;
const EDIT_AMBIGUOUS =
  /^(?:maybe|perhaps|if|quiz[aá]s|peut-être|vielleicht)\b|\b(?:maybe|perhaps|whether|quiz[aá]s|peut-être|vielleicht)\b|\b(?:don['’]t|do not|never) (?:edit|replace|overwrite|apply|rewrite|change|paste|insert)\b|\bwithout (?:replacing|overwriting|editing|changing|pasting|inserting)\b|\b(?:and |just )?show me\b|\bshow me first\b|\bor (?:show|keep|leave|just)\b|\b(?:and|then) (?:send|submit|post|publish|press|open|launch|click|close|quit)\b/u;
const NON_EDIT_ASSISTANT_COMMAND =
  /^(?:(?:check|list|schedule|book|remind me|play|connect|disconnect|define|count|critique|review|suggest)\b|create (?:a |an )?(?:note|issue|ticket|task|event|meeting|reminder|folder|pr|pull request)\b|set (?:a |an )?(?:timer|alarm|reminder)\b|take a screenshot\b|look (?:at|up)\b|read (?:(?:this|that|it) )?aloud\b|comment on\b|show me\b|give me (?:feedback|suggestions|a review)\b|good (?:morning|afternoon|evening|night)\b|looks good\b|hold on\b|no,? wait\b|(?:abre|ouvre|öffne|apri|abra|открой|відкрий|افتح|no importa|déjalo|dejalo|laisse tomber|vergiss es|lascia stare|esquece|deix[ea] (?:para|pra) l[aá]|неважно|забудь)(?!\p{L})|打开|打開|いいや|算了|不用了)|開いて$/u;
const EXTERNAL_REFUSAL_OR_HEDGE =
  /\b(?:maybe|perhaps|whether|if|or (?:show|wait|keep|leave|just)|(?:don['’]t|do not|never) (?:paste|put|insert|write|type|send))\b/;

const HANDOFF_VERBS =
  "(?:send|share|forward|pass|hand off|copy|envía(?:lo|la|me|nos)?|envia(?:lo|la|me|nos)?|manda(?:lo|la)?|comparte|envoie(?:-le|-la|-les)?|envoies|partage|schick(?:e|en)?|sende(?:n)?|teile(?:n)?|invia|condividi|envie|compartilhe|отправь|перешли|поделись|надішли|أرسل|ارسل|شارك)";
const HANDOFF_PREPOSITIONS =
  "(?:to|with|into|in|a|al|con|à|au|avec|an|mit|para|com|в|на|с|до|إلى|الى)";
const HANDOFF_ASK_VERBS = "(?:ask|tell|message|prompt)";
const HANDOFF_FILLER_PREFIX =
  /^(?:(?:a )?(?:new )?(?:chat|conversation|thread|tab|window) (?:in|with) |(?:a )?new |(?:the|my|this|el|la|le|l'|der|die|das|den|dem|o|os|as) )+/u;
const HANDOFF_TRAILING_CLAUSE =
  /(?: (?:window|app|chat|conversation|thread|tab)| (?:to|and|asking|for|with|in|about|que|pour|um) .+)$/u;
const HANDOFF_NON_DEST_PREPOSITION_TAIL =
  /^(?:(?:a|the|this|my) (?:screenshot|image|capture|photo|picture|file|attachment)|english|spanish|french|german|italian|portuguese|japanese|chinese|arabic|russian|ukrainian)\b/;
const HANDOFF_TRAILING_INFINITIVE =
  /^(?:summarize|review|explain|fix|check|help|answer|write|draft|debug|refactor|analyze|analyse|inspect|read|translate|run|test|build|look|implement|create|make|find|solve|update)\b/;

// Mirrors resolveTargetForAppQuery aliases in src/helpers/annotateTargets.js so
// STT variants and canonical target labels stay aligned across both boundaries.
const TARGET_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ["claude code", "claudecode", "claude cli"],
  ["claude", "claude desktop", "claude ai"],
  ["chatgpt", "chat gpt", "codex", "openai"],
  ["gemini", "google gemini", "gemini cli", "google ai studio", "ai studio"],
  ["antigravity", "anti gravity", "google antigravity"],
  ["cursor"],
  ["grok"],
  ["visual studio code", "vs code", "vscode"],
  ["chrome", "google chrome"],
  ["notes", "apple notes"],
  ["iterm", "iterm2", "iterm 2"],
  ["clipboard", "copy", "copy only"],
  ["previous", "previous app", "last app"],
];

const TARGET_CANONICAL = new Map<string, string>();
for (const group of TARGET_ALIAS_GROUPS) {
  const canonical = group[0];
  for (const alias of group) {
    TARGET_CANONICAL.set(alias, canonical);
    TARGET_CANONICAL.set(alias.replace(/\s+/g, ""), canonical);
  }
}

function words(text: string): string {
  return (
    text
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.join(" ") ?? ""
  );
}

function canonicalTarget(text: string): string {
  const normalized = words(text);
  if (!normalized) return "";
  return (
    TARGET_CANONICAL.get(normalized) ??
    TARGET_CANONICAL.get(normalized.replace(/\s+/g, "")) ??
    normalized
  );
}

function normalizeBase(transcript: string): { request: string; hadPolitePrefix: boolean } {
  const cleaned = transcript.trim().toLowerCase().replace(/\s+/g, " ").replace(GREETING_PREFIX, "");
  const withoutPolite = cleaned.replace(POLITE_PREFIX, "");
  return {
    request: withoutPolite.replace(/\s*[.!?？؟。！]+$/u, ""),
    hadPolitePrefix: withoutPolite !== cleaned,
  };
}

function stripQuotedOrColonPayload(request: string): string {
  const colonMatch = request.match(/^([^:]+):/);
  if (colonMatch && /\b(?:here|cursor|caret)\b/.test(colonMatch[1])) return colonMatch[1];
  return request.replace(/"[^"]*"|“[^”]*”|'[^']*'/g, '""');
}

function extractCjkHandoffDestination(request: string): string | null {
  // Japanese SOV: "これをCodexに送って", "Codexに送信して"
  if (/(?:送っ|送信|共有)/u.test(request)) {
    const ja = request.match(
      /(?:これを|それを|あれを|スクリーンショットを)?\s*([a-z0-9][a-z0-9 ._-]{0,40}?)\s*[にへ]\s*(?:送っ|送信|共有)/u
    );
    if (ja) return ja[1].trim();
  }
  // Chinese: "把这个发给Codex", "发送这个给Codex", "把截图分享给Claude"
  if (/(?:给|給)/u.test(request)) {
    const zh = request.match(
      /(?:发送|發送|发|發|分享|转发|轉發).{0,40}?(?:给|給)\s*([a-z0-9][a-z0-9 ._-]{0,40})/u
    );
    if (zh) return zh[1].trim();
  }
  return null;
}

function extractHandoffDestination(request: string): string | null {
  if (/^(?:maybe|perhaps|don['’]t|do not|never|if|should)\b/.test(request)) return null;
  if (
    ENGLISH_QUESTION_LEAD.test(request) ||
    ENGLISH_INFO_LEAD.test(request) ||
    LOCALIZED_QUESTION_LEAD.test(request)
  ) {
    return null;
  }

  const cjk = extractCjkHandoffDestination(request);
  if (cjk) return cjk;

  // "Have Claude review this"
  const haveApp = request.match(
    /^have (?:the |my )?(.+?) (?:review|check|fix|explain|summarize|write|draft|answer|look at)\b/
  );
  if (haveApp) return haveApp[1];

  // Direct or compound "... and send/share/copy ... to/with <destination>"
  const handoffClause =
    request.match(new RegExp(`(?:^|\\band )(${HANDOFF_VERBS}(?:\\s+.+))$`, "u"))?.[1] ?? null;
  if (handoffClause) {
    // Strip trailing politeness and "in/into a new chat|conversation|thread|tab|window"
    // so "Send this prompt to Codex in a new chat please" resolves to "Codex",
    // while keeping "Send this to a new chat in Codex" intact.
    const clause = handoffClause
      .replace(TRAILING_PLEASE, "")
      .replace(/ (?:in|into) a new (?:chat|conversation|thread|tab|window)$/, "");
    const prepositionPattern = new RegExp(`(?:^|\\s)${HANDOFF_PREPOSITIONS}\\s+`, "gu");
    const matches = [...clause.matchAll(prepositionPattern)];
    if (matches.length > 0) {
      const isNonDestinationMatch = (match: RegExpMatchArray): boolean => {
        const prep = match[0].trim();
        const tail = clause.slice((match.index ?? 0) + match[0].length).trim();
        return (
          (prep === "to" && HANDOFF_TRAILING_INFINITIVE.test(tail)) ||
          ((prep === "with" || prep === "in") && HANDOFF_NON_DEST_PREPOSITION_TAIL.test(tail))
        );
      };
      let chosenIndex = matches.length - 1;
      while (chosenIndex >= 0 && isNonDestinationMatch(matches[chosenIndex])) {
        chosenIndex -= 1;
      }
      if (chosenIndex >= 0) {
        const chosen = matches[chosenIndex];
        return clause.slice((chosen.index ?? 0) + chosen[0].length).trim();
      }
    }
  }

  // "Open a new chat in Codex and send this" / "Open Codex and send this"
  const openAndSend = request.match(
    /^(?:open|launch|switch to) (?:(?:a )?(?:new )?(?:chat|conversation|tab|window) in )?(?:the |my )?(.+?) and (?:send|share|forward|pass|hand off)\b/
  );
  if (openAndSend) return openAndSend[1];

  const askTarget = request.match(new RegExp(`^${HANDOFF_ASK_VERBS} (?!me\\b)(.+)$`, "u"))?.[1];
  if (askTarget) return askTarget;

  return null;
}

function cleanHandoffCandidate(rawDestination: string): string {
  let candidate = rawDestination
    .trim()
    .replace(TRAILING_PLEASE, "")
    .replace(HANDOFF_FILLER_PREFIX, "");
  // Strip trailing app/clause qualifiers ("Cursor window", "Codex to summarize this",
  // "Claude how do I fix this", "Codex in a new chat"), while keeping canonical
  // multi-word aliases like "last app" / "previous app" intact.
  candidate = candidate
    .replace(/ (?:in|into) a new (?:chat|conversation|thread|tab|window).*$/, "")
    .replace(/ how (?:do|can|could|should|would) (?:i|we)\b.*$/, "")
    .replace(/ (?:please|now)$/, "")
    .trim();
  if (TARGET_CANONICAL.has(words(candidate))) return candidate;
  return candidate
    .replace(HANDOFF_TRAILING_CLAUSE, "")
    .replace(/ (?:window|app|chat|conversation|thread|tab)$/, "")
    .trim();
}

// App handoff can start a new chat and paste without a caret or a desktop
// action. Bind it to the destination in a direct request on this turn.
export function requestedAppHandoff(transcript: string): ((target: string) => boolean) | undefined {
  const { request } = normalizeBase(transcript);
  const rawDestination = extractHandoffDestination(request);
  if (!rawDestination) return;
  const candidate = cleanHandoffCandidate(rawDestination);
  const namedWords = words(candidate);
  if (!namedWords) return;
  const namedCanonical = canonicalTarget(candidate);
  const namedCompact = namedWords.replace(/\s+/g, "");

  return (target: string) => {
    const targetWords = words(target);
    if (!targetWords) return false;
    const targetCanonical = canonicalTarget(target);
    if (namedCanonical === targetCanonical) return true;
    const targetCompact = targetWords.replace(/\s+/g, "");
    if (namedCompact === targetCompact) return true;
    // Prevent "Claude Code" (including with trailing words like "Claude Code please")
    // from matching bare "Claude".
    if (
      (namedWords === "claude code" || namedWords.startsWith("claude code ")) &&
      targetWords === "claude"
    ) {
      return false;
    }
    if (namedCanonical !== namedWords && targetCanonical !== namedCanonical) return false;
    return namedWords.startsWith(targetWords + " ");
  };
}

/** True when the user asked to type literal text directly without naming an external app or compound action. */
export function isLiteralTypingRequest(transcript: string): boolean {
  const { request } = normalizeBase(transcript);
  const match = request.match(/^type (.+)$/);
  if (!match) return false;
  const rest = match[1].replace(TRAILING_PLEASE, "");
  const frame = stripQuotedOrColonPayload(request);
  return (
    !EXTERNAL_TARGET_CLAUSE.test(frame) &&
    !PLACEMENT_AMBIGUOUS.test(frame) &&
    !/^(?:about|of|why|how|what|where|whether)\b/.test(rest) &&
    !/^(?:a |an |the |my )?(?:reply|message|email|note|letter|response)\b/.test(rest)
  );
}

/**
 * True for UI / how-to / where-is guidance questions that benefit from Guide
 * mode's read-only observation and visual annotations (never factual Q&A like
 * weather, gratitude, drafts, or caret insertions).
 */
export function isGuideGuidanceRequest(transcript: string): boolean {
  const { request } = normalizeBase(transcript);
  return GUIDE_GUIDANCE_REQUEST.test(request);
}

/**
 * True when a user reply to an `ask_user` prompt cancels, declines, or switches
 * to an unrelated command rather than confirming a prior app handoff.
 */
export function isHandoffFollowUpCancelled(transcript: string): boolean {
  const rawLower = transcript
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\s*[.!?？؟。！]+$/u, "");
  if (/^(?:wait(?: a (?:sec|second|moment|minute))?|no,? wait|hold on)$/.test(rawLower)) {
    return true;
  }
  const { request } = normalizeBase(transcript);
  return HANDOFF_FOLLOWUP_CANCEL.test(request) || UNRELATED_ACTION_LEAD.test(request);
}

/**
 * True when a user reply to an `ask_user` prompt can continue a prior app handoff
 * (confirmations or negative option answers like "Don't include the screenshot",
 * never cancellations or unrelated questions).
 */
export function isHandoffFollowUpReply(transcript: string): boolean {
  if (isHandoffFollowUpCancelled(transcript)) return false;
  const intent = assistantIntent(transcript);
  if (intent === "other") return true;
  if (intent === "panel") {
    const { request } = normalizeBase(transcript);
    return /^(?:don['’]t|do not)\b/.test(request) && !/[?？؟]$/.test(transcript.trim());
  }
  return false;
}

/**
 * True when an external highlighted selection may be sent to `editSelectedText`,
 * letting the LLM decide whether to return replacement text or fall back (`null`)
 * to the chat panel. Blocks clear questions, drafts, app handoffs, desktop
 * actions, and hedged/refused edit requests.
 */
export function canEditHighlightedSelection(transcript: string): boolean {
  if (isVoiceStopCommand(transcript)) return false;
  if (requestedAppHandoff(transcript)) return false;
  const intent = assistantIntent(transcript);
  if (intent === "edit") return true;
  if (intent !== "other") return false;
  if (isHandoffFollowUpCancelled(transcript)) return false;
  const { request } = normalizeBase(transcript);
  if (
    !request ||
    DIRECT_ACTION_LEAD.test(request) ||
    UNRELATED_ACTION_LEAD.test(request) ||
    SCREEN_OR_ROUTINE_QUERY.test(request) ||
    COMPOUND_DESKTOP_COMMAND.test(request) ||
    COMPOUND_DESKTOP_ACTION.test(request) ||
    NON_EDIT_ASSISTANT_COMMAND.test(request)
  ) {
    return false;
  }
  const frame = stripQuotedOrColonPayload(request);
  if (EXTERNAL_TARGET_CLAUSE.test(frame) && !DESTINATION.test(frame.replace(TRAILING_PLEASE, ""))) {
    return false;
  }
  return !EDIT_AMBIGUOUS.test(frame);
}

// Only a direct instruction in the transcript can authorize a write. In
// particular, a question can mention an insertion and a draft can end in '?'.
export function assistantIntent(transcript: string): AssistantIntent {
  const raw = transcript.trim();
  const { request, hadPolitePrefix } = normalizeBase(raw);

  // Read-only screen/routine inspection and compound question+command requests
  // still need desktop tools rather than being withheld as plain panel Q&A.
  if (SCREEN_OR_ROUTINE_QUERY.test(request) || COMPOUND_DESKTOP_COMMAND.test(request)) {
    return "other";
  }

  // Direct commands and app handoffs can embed a question as their payload
  // (e.g. "Ask Claude how do I fix this?", "Open Chrome and search how do I...").
  const directHandoff = requestedAppHandoff(raw);
  const startsWithDirectAction = DIRECT_ACTION_LEAD.test(request);
  const frame = stripQuotedOrColonPayload(request);
  const hasExternalTarget =
    EXTERNAL_TARGET_CLAUSE.test(frame) && !DESTINATION.test(frame.replace(TRAILING_PLEASE, ""));
  const editAmbiguous = EDIT_AMBIGUOUS.test(frame);
  const isLocalizedEdit =
    !directHandoff &&
    !hasExternalTarget &&
    !NON_SELECTION_ITEM_QUALIFIER.test(frame) &&
    !COMPOUND_DESKTOP_ACTION.test(frame) &&
    LOCALIZED_EDIT_COMMAND.test(request);

  if (
    !startsWithDirectAction &&
    !directHandoff &&
    !isLocalizedEdit &&
    (ENGLISH_QUESTION_LEAD.test(request) ||
      ENGLISH_INFO_LEAD.test(request) ||
      LOCALIZED_QUESTION_LEAD.test(request) ||
      /\bhow (?:do|can|could|should|would) (?:i|we)\b/.test(request) ||
      ENGLISH_AUX_QUESTION.test(request) ||
      request.startsWith("¿"))
  ) {
    return "panel";
  }

  const isDraftLead =
    /^(?:write|draft|compose|brainstorm|rewrite|rephrase|help me (?:write|draft|brainstorm|with a reply))\b/.test(
      request
    ) || LOCALIZED_DRAFT_LEAD.test(request);
  const fallback: AssistantIntent = isDraftLead ? "draft" : "panel";

  const placementAmbiguous = PLACEMENT_AMBIGUOUS.test(frame);

  // Explicit "write/draft ... and insert/paste/type/put <destination>" must be
  // checked before write-content guards ("Write an email about Q3 and paste it here").
  const draftAndPlace = request.match(
    /^(?:write|draft|compose|brainstorm|generate|help me (?:write|draft|brainstorm)) .+ and (?:insert|paste|type|put) (.+)$/
  );
  if (draftAndPlace && DESTINATION.test(draftAndPlace[1].replace(TRAILING_PLEASE, ""))) {
    return placementAmbiguous ? fallback : "insert";
  }

  // Direct app handoffs (including compound draft/edit + handoff in any language)
  // need app handoff tools rather than edit or panel-only draft mode.
  if (directHandoff) {
    return "other";
  }

  // Direct commands targeting a named external app/UI field ("Write hello in TextEdit",
  // "Paste this in Slack", 'Type "Blue" into the Subject field in Editor. Do not submit it.')
  // belong to desktop control — unless refused/hedged or ordinary draft prose.
  const externalLead = request.match(/^(write|draft|compose|insert|paste|put|type)\b/);
  if (externalLead && hasExternalTarget) {
    const verb = externalLead[1];
    const postVerbFrame = frame.replace(/^(?:write|draft|compose)\s+/, "");
    const isProseDraft =
      (verb === "write" || verb === "draft" || verb === "compose") &&
      NON_PLACEMENT_WRITE_CONTEXT.test(postVerbFrame);
    if (isProseDraft || EXTERNAL_REFUSAL_OR_HEDGE.test(frame)) {
      return fallback;
    }
    return "other";
  }

  if (
    !hasExternalTarget &&
    !NON_SELECTION_ITEM_QUALIFIER.test(frame) &&
    !COMPOUND_DESKTOP_ACTION.test(frame) &&
    (EDIT_COMMAND.test(request) || STYLE_COMMAND.test(request) || isLocalizedEdit)
  ) {
    return editAmbiguous ? fallback : "edit";
  }

  if (LOCALIZED_INSERT_COMMAND.test(request)) {
    return placementAmbiguous ? fallback : "insert";
  }

  const placement = request.match(/^(insert|paste|type|put|write) (.+)$/);
  if (placement) {
    const [, verb, rawRest] = placement;
    const rest = rawRest.replace(TRAILING_PLEASE, "");
    if (verb === "put" && PHRASAL_PUT.test(rest)) return "panel";
    if (/^(?:about|of|why|how|what|where|whether)\b/.test(rest)) return fallback;

    // "Write a reply here saying I will be late" places the reply at the caret.
    if (verb === "write" && /^.+ here (?:saying|that)\b/.test(rest)) {
      return placementAmbiguous ? fallback : "insert";
    }

    const explicitDestination = DESTINATION.test(rest);
    const nonHereDestination = explicitDestination && !/(?:^| )here$/.test(rest);
    if (verb === "write" && !nonHereDestination && NON_PLACEMENT_WRITE_CONTEXT.test(rest)) {
      return fallback;
    }

    if (
      explicitDestination ||
      /^(?:here|at (?:the |my )?(?:cursor|caret))[:,]?(?: |$)/.test(rest) ||
      (verb === "type" && /^(?:"[^"]+"|“[^”]+”|'[^']+')$/.test(rest))
    ) {
      return placementAmbiguous ? fallback : "insert";
    }

    // Un-anchored insert/paste/put (e.g. "Insert a thank-you note", "Paste the summary")
    // or long prose "Type a reply to Sarah" stay in the panel rather than firing desktop_action.
    if (verb === "insert" || verb === "paste" || verb === "put") return fallback;
    if (
      verb === "type" &&
      /^(?:a |an |the |my )?(?:reply|message|email|note|letter|response)\b/.test(rest)
    ) {
      return fallback;
    }
  }

  if (/^(?:don['’]t|do not|never|maybe|if|perhaps|should)\b/.test(request)) return "panel";
  if (fallback === "draft") return "draft";

  // Catch remaining non-English or unmarked questions ending in a question mark
  // when they were not polite commands or direct app handoffs.
  if (/[?？؟]$/.test(raw) && !hadPolitePrefix && !startsWithDirectAction && !directHandoff) {
    return "panel";
  }

  return "other";
}
