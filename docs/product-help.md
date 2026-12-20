# Product help in Chat and Voice Assistant

Product questions use the selected model and the normal conversation flow; nothing intercepts an ordinary chat. When the model can call tools, it has two read-only tools:

- `search_localwhispr_help` reads one of the built-in topics in `src/config/productHelpTopics.json` (hotkeys, microphone, models, meetings, calendar, languages, assistant). The text ships with the app and is in English; the model answers in the user's language.
- `get_localwhispr_context` reads a small set of current settings (activation mode, hotkeys, engines, languages and similar), never credentials, endpoints, custom model names, device labels, paths, notes, dictionaries or calendar contents.

Nothing is fetched from the network. A model without tools answers from its own knowledge, and the user can check Settings directly. Help adds no Help menu or support link.

The reply lists the built-in topics it used ("Built-in help") and, when settings were read, a collapsed card with the values. Tool metadata keeps only the topic titles and a compact settings snapshot, never the article text. Copy includes the answer and the topic list.

Code: `src/services/help/productHelp.ts`, `src/services/help/helpContext.ts`, `src/services/tools/productHelpTools.ts`, `src/components/chat/helpEvidence.ts`, `GroundedHelpEvidence.tsx`. Tests: `test/services/productHelpTools.test.js`, `test/components/helpEvidence.test.js`.

To change what help says, edit `productHelpTopics.json` and set its `reviewedAt` to the day you checked the text against the app.
