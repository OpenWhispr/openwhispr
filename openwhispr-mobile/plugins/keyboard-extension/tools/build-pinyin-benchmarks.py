"""Builds the Simplified Chinese (pinyin) keyboard benchmarks.

    python3 -I tools/build-pinyin-benchmarks.py

Needs `jieba`, `pypinyin` and `opencc-python-reimplemented` and the downloads of
`tools/fetch-sources.sh`. Output goes to tests/benchmarks/, deterministic, the test splits frozen
as tools/build-benchmarks.py freezes the others (hashes in tests/benchmarks/README.md).

- sentences.zh.{dev,test}.tsv: Universal Dependencies Chinese-GSDSimp (CC BY-SA 4.0), with the
  treebank's own word boundaries. One sentence a line: the words, a tab, their readings
  (toneless, ü as v; "-" for a token that is typed as it is: punctuation, digits, Latin). The
  readings are pypinyin's for each word: the treebank's own transliteration was made character
  by character and misreads one word in 25 ("地区" as "dequ", "银行" as "yinxing").
- sentences.zh-chat.{dev,test}.tsv: the same for the Tatoeba sentences (CC BY 2.0 FR) that
  tools/build-pinyin-lexicon.py holds out, everyday sentences of the kind a phone types. Tatoeba
  has no word boundaries or readings, so these come from jieba and pypinyin.
- typos.zh-qwerty.{dev,test}.tsv: words of the UD sentences with one slip in their pinyin:
  the words before, the slipped pinyin, the word, its pinyin.
- swipe-words.zh.tsv: the commonest Simplified words of the OpenSubtitles list (CC BY-SA
  4.0) with pypinyin's reading: word, count, reading.
"""

import bz2
import hashlib
import importlib.util
import random
import re
from pathlib import Path

TOOLS = Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), TOOLS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


shared = load("build-benchmarks")
lexicon = load("build-pinyin-lexicon")
CACHE = shared.CACHE
ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"]
CHAT_SENTENCES = 2000


def row(tokens):
    return " ".join(form for form, _ in tokens) + "\t" + " ".join(reading or "-" for _, reading in tokens)


def ud_rows(split):
    from pypinyin import Style, lazy_pinyin

    valid = re.compile(r"[a-z]+")
    rows = []
    for _, forms in lexicon.ud_sentences(split):
        tokens = []
        valid_sentence = True
        for form in forms:
            if " " in form:
                valid_sentence = False
                break
            if lexicon.HANZI.fullmatch(form):
                syllables = lazy_pinyin(form, style=Style.NORMAL, errors="ignore")
                if len(syllables) != len(form) or not all(valid.fullmatch(s) for s in syllables):
                    valid_sentence = False
                    break
                tokens.append((form, "".join(syllables)))
            else:
                tokens.append((form, ""))
        # Skip sentences with a space inside a token or a Hanzi word pypinyin cannot read cleanly.
        if valid_sentence and any(reading for _, reading in tokens):
            rows.append(tokens)
    return rows


def chat_rows():
    """dev and test rows from the Tatoeba sentences the lexicon never saw."""
    import jieba
    import opencc
    from pypinyin import Style, lazy_pinyin

    valid = re.compile(r"[a-z]+")
    jieba.setLogLevel(60)
    converter = opencc.OpenCC("t2s")
    splits = {"dev": [], "test": []}
    seen = set()
    with bz2.open(CACHE / lexicon.TATOEBA / "sentences.tsv.bz2", "rt", encoding="utf-8") as lines:
        for line in lines:
            sentence_id, _, text = line.rstrip("\n").split("\t", 2)
            if not lexicon.is_held_out_tatoeba(sentence_id):
                continue
            text = converter.convert(text.strip())
            if text in seen or " " in text or "\t" in text:
                continue
            seen.add(text)
            tokens, position, valid_sentence = [], 0, True
            for match in lexicon.HANZI.finditer(text):
                if match.start() > position:
                    tokens.append((text[position:match.start()], ""))
                for word in jieba.cut(match.group(), HMM=False):
                    syllables = lazy_pinyin(word, style=Style.NORMAL, errors="ignore")
                    if len(syllables) != len(word) or not all(valid.fullmatch(s) for s in syllables):
                        valid_sentence = False
                        break
                    tokens.append((word, "".join(syllables)))
                if not valid_sentence:
                    break
                position = match.end()
            if position < len(text):
                tokens.append((text[position:], ""))
            if not valid_sentence or not any(reading for _, reading in tokens):
                continue
            digest = hashlib.sha1(f"zh-chat:{sentence_id}".encode()).digest()[0]
            splits["dev" if digest % 2 == 0 else "test"].append((int(sentence_id), tokens))
    return {name: [tokens for _, tokens in sorted(rows, key=lambda item: item[0])[:CHAT_SENTENCES]] for name, rows in splits.items()}


def typos(sentences, seed, count):
    near = shared.neighbours(ROWS)
    rng = random.Random(seed)
    candidates = []
    for tokens in sentences:
        for index, (form, reading) in enumerate(tokens):
            if len(reading) < 3:
                continue
            # The words before, back to the last token that isn't one.
            before = []
            for other, other_reading in reversed(tokens[max(0, index - 3):index]):
                if not other_reading:
                    break
                before.insert(0, other)
            start = index == 0 or (not before and tokens[index - 1][0] in lexicon.SENTENCE_END)
            candidates.append(("^" if start else " ".join(before), form, reading))
    rng.shuffle(candidates)
    rows = []
    for context, form, reading in candidates:
        typo = shared.typo_for(reading, "en", near, rng)
        if typo:
            rows.append(f"{context}\t{typo}\t{form}\t{reading}")
        if len(rows) == count:
            break
    return rows


def is_simplified(word, converter):
    """Whether a word of the subtitle list is Simplified Chinese: the list also holds
    Traditional subtitles and characters from files read in the wrong encoding."""
    try:
        word.encode("gb2312")
    except UnicodeEncodeError:
        return False
    return converter.convert(word) == word


def swipe_words(count=10000):
    from pypinyin import Style, lazy_pinyin

    from opencc import OpenCC

    converter = OpenCC("t2s")
    rows = []
    for line in (CACHE / "opensubtitles-freq/zh_cn_50k.txt").read_text(encoding="utf-8").splitlines():
        word, _, frequency = line.partition(" ")
        if not lexicon.HANZI.fullmatch(word) or not is_simplified(word, converter):
            continue
        syllables = lazy_pinyin(word, style=Style.NORMAL, errors="ignore")
        reading = "".join(syllables)
        # A swipe needs two keys.
        if len(syllables) != len(word) or not reading.isalpha() or len(set(reading)) < 2:
            continue
        rows.append(f"{word}\t{frequency}\t{reading}")
        if len(rows) == count:
            break
    return rows


def main():
    dev, test = ud_rows("dev"), ud_rows("test")
    shared.write("sentences.zh.dev.tsv", [row(tokens) for tokens in dev], frozen=False)
    shared.write("sentences.zh.test.tsv", [row(tokens) for tokens in test], frozen=True)
    chat = chat_rows()
    shared.write("sentences.zh-chat.dev.tsv", [row(tokens) for tokens in chat["dev"]], frozen=False)
    shared.write("sentences.zh-chat.test.tsv", [row(tokens) for tokens in chat["test"]], frozen=True)
    shared.write("typos.zh-qwerty.dev.tsv", typos(dev, 1101, 5000), frozen=False)
    shared.write("typos.zh-qwerty.test.tsv", typos(test, 2202, 5000), frozen=True)
    shared.write("swipe-words.zh.tsv", swipe_words(), frozen=True)


if __name__ == "__main__":
    main()
