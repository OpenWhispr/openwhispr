"""Builds the keyboard's bundled Simplified Chinese (pinyin) lexicon and language model.

    python3 -I tools/build-pinyin-lexicon.py

Needs `jieba`, `pypinyin` and `opencc-python-reimplemented` (build time only; nothing of them
ships) and the corpora `tools/fetch-sources.sh` downloaded into data/.cache (Leipzig Corpora
Collection and Tatoeba; see data/LICENSES.md). Writes ios/Resources/lexicon-zh.bin, read by
`TypingLexicon.swift`. Deterministic for the same downloads and tool versions.

The file is the OWLX layout tools/build-lexicon.py documents, version 3, with two differences:

- A word is written in Chinese characters and filed under its reading: its pinyin without
  tones, the syllables run together, ü as v ("你好" under "nihao", "女" under "nv"). The trie
  is over those letters, so everything that walks it (typing, swiping, hit targets) works on the
  QWERTY keys.
- One more section follows the bigram table (a seventh offset in the header):

      texts    wordCount u32: the word ids sorted by the words' UTF-8 bytes, so the id of a word
               read back from the text field is a binary search

A character with several common readings has an entry for each ("行" under "xing" and "hang"),
its frequency split by how often each reading occurs in the corpus's words. A word of several
characters has one reading, the one pypinyin gives it in context. Syllables written lüe and nüe
are also filed under "lue" and "nue", as most people type them.

Sentences that share a run of eight characters with the benchmark's dev or test sentences
(Universal Dependencies Chinese-GSDSimp, which is Wikipedia text like one of the corpora) or that
are held out of Tatoeba for it are left out, so the benchmarks never score text the model saw.
"""

import bz2
import hashlib
import math
import multiprocessing
import os
import re
import struct
import sys
import tarfile
from collections import Counter, defaultdict
from pathlib import Path

PLUGIN = Path(__file__).resolve().parents[1]
CACHE = PLUGIN / "data/.cache"
OUT = PLUGIN / "ios/Resources"

# The one Chinese corpus of the collection its server would hand over when this was built;
# the news and web corpora (zho_news_2007-2009_1M, zho-cn_web_2015_1M) would add everyday
# text. Adding one changes the lexicon, so it is a deliberate rebuild, not something the
# builder picks up by itself.
LEIPZIG = ["leipzig-zho-wiki"]
TATOEBA = "tatoeba-cmn"
UD = "ud-zh-gsdsimp"
# Tatoeba is short everyday sentences, the kind a phone keyboard types most, and a tenth the
# size of one Leipzig corpus, so each of its sentences counts several times.
TATOEBA_WEIGHT = 6
MAX_WORDS = 160_000
MIN_COUNT = 8
MIN_CHARACTER_COUNT = 2
MIN_PAIR_COUNT = float(os.environ.get("PINYIN_MIN_PAIR", "1.5"))
MAX_PAIRS = 2_600_000
# A node counts the words that end at it in one byte.
MAX_HOMOPHONES = 255
# A second reading of a character needs this share of the character's uses to get an entry.
MIN_READING_SHARE = 0.005
HELD_OUT_WINDOW = 8
# A word of several characters also counts, this much, as its characters one by one: "一个"
# is then also "一" and "个", which is how they are typed and picked when taken one at a time.
CHARACTER_WEIGHT = float(os.environ.get("PINYIN_CHARACTER_WEIGHT", "0.25"))
# Standard IME readings that pypinyin's single-character default omits or mis-files (e.g. "谁"
# as "shei", adverbial "地" as "de", "得" as "dei", "嗯" as "en" rather than single-letter "n").
COLLOQUIAL_READINGS = {
    "谁": [("shui", 0.55), ("shei", 0.45)],
    "地": [("di", 0.65), ("de", 0.35)],
    "得": [("de", 0.85), ("dei", 0.15)],
    "嗯": [("en", 0.90), ("ng", 0.10)],
    "熟": [("shu", 0.80), ("shou", 0.20)],
    "血": [("xue", 0.80), ("xie", 0.20)],
    "曾": [("ceng", 0.85), ("zeng", 0.15)],
    "会": [("hui", 0.95), ("kuai", 0.05)],
    "了": [("le", 0.95), ("liao", 0.05)],
    "没": [("mei", 0.95), ("mo", 0.05)],
    "参": [("can", 0.92), ("shen", 0.08)],
    "系": [("xi", 0.90), ("ji", 0.10)],
    "盛": [("sheng", 0.85), ("cheng", 0.15)],
    "省": [("sheng", 0.95), ("xing", 0.05)],
    "卡": [("ka", 0.95), ("qia", 0.05)],
    "落": [("luo", 0.95), ("la", 0.05)],
    "车": [("che", 0.97), ("ju", 0.03)],
    "数": [("shu", 0.95), ("shuo", 0.05)],
    "给": [("gei", 0.95), ("ji", 0.05)],
    "着": [("zhe", 0.85), ("zhao", 0.10), ("zhuo", 0.05)],
    "哪": [("na", 0.90), ("nei", 0.10)],
    "这": [("zhe", 0.92), ("zhei", 0.08)],
    "那": [("na", 0.92), ("nei", 0.08)],
}
# Only vowel syllables are valid single-letter pinyin readings.
VALID_SINGLE_LETTER_KEYS = frozenset("aeo")

HANZI = re.compile(r"[\u4e00-\u9fff]+")
SENTENCE_END = "。！？；…!?;"
SEGMENTED = CACHE / "zh-segmented.txt"
SEGMENT_SCHEMA = "v2"


def gb2312_level1_characters():
    """All 3,755 GB2312 Level 1 Simplified Chinese characters."""
    chars = []
    for lead in range(0xB0, 0xD8):
        for trail in range(0xA1, 0xFF):
            if lead == 0xD7 and trail >= 0xFA:
                continue
            chars.append(bytes([lead, trail]).decode("gb2312"))
    return chars


def is_gb2312(word):
    try:
        word.encode("gb2312")
        return True
    except UnicodeEncodeError:
        return False


def is_held_out_tatoeba(sentence_id):
    """One Tatoeba sentence in twenty is kept for the benchmark (tools/build-pinyin-benchmarks.py)."""
    return hashlib.sha1(f"tatoeba-cmn:{sentence_id}".encode()).digest()[0] % 20 == 0


def ud_sentences(split):
    """(text, [form]) per sentence."""
    sentences, text, forms = [], None, []
    for line in (CACHE / UD / f"{split}.conllu").read_text(encoding="utf-8").splitlines():
        if line.startswith("# text = "):
            text = line[len("# text = "):].strip()
        elif not line:
            if text and forms:
                sentences.append((text, forms))
            text, forms = None, []
        elif not line.startswith("#"):
            columns = line.split("\t")
            if len(columns) > 1 and columns[0].isdigit():
                forms.append(columns[1])
    return sentences


def held_out_filters():
    """(windows, exact_texts) for UD dev/test and held-out Tatoeba sentences (converted to
    Simplified) so duplicate sentences under distinct IDs never leak into training."""
    import opencc

    converter = opencc.OpenCC("t2s")
    windows = set()
    exact_texts = set()

    def record(text):
        normalized = converter.convert(text.strip())
        if not normalized:
            return
        exact_texts.add(normalized)
        for run in HANZI.findall(normalized):
            for start in range(len(run) - HELD_OUT_WINDOW + 1):
                windows.add(run[start:start + HELD_OUT_WINDOW])

    for split in ("dev", "test"):
        for text, _ in ud_sentences(split):
            record(text)
    with bz2.open(CACHE / TATOEBA / "sentences.tsv.bz2", "rt", encoding="utf-8") as lines:
        for line in lines:
            sentence_id, _, text = line.rstrip("\n").split("\t", 2)
            if is_held_out_tatoeba(sentence_id):
                record(text)
    return windows, exact_texts


def segment_fingerprint(windows, exact_texts):
    spec = f"{SEGMENT_SCHEMA}:{','.join(LEIPZIG)}:{TATOEBA}:{TATOEBA_WEIGHT}:{HELD_OUT_WINDOW}:{len(windows)}:{len(exact_texts)}"
    return hashlib.sha256(spec.encode()).hexdigest()[:16]


def raw_sentences():
    """(weight, text) for every corpus sentence, in a fixed order."""
    for folder in LEIPZIG:
        path = CACHE / folder / "corpus.tar.gz"
        if not path.exists():
            print(f"  {folder} is not downloaded; building without it")
            continue
        with tarfile.open(path) as archive:
            for member in archive:
                if member.name.endswith("-sentences.txt"):
                    for line in archive.extractfile(member):
                        yield 1, line.decode("utf-8", "replace").rstrip("\n").partition("\t")[2]
    with bz2.open(CACHE / TATOEBA / "sentences.tsv.bz2", "rt", encoding="utf-8") as lines:
        for line in lines:
            sentence_id, _, text = line.rstrip("\n").split("\t", 2)
            if not is_held_out_tatoeba(sentence_id):
                yield TATOEBA_WEIGHT, text


_converter = None
_windows = None
_exact_texts = None


def _start_worker(windows, exact_texts):
    global _converter, _windows, _exact_texts
    import jieba
    import opencc

    jieba.setLogLevel(60)
    jieba.initialize()
    _converter = opencc.OpenCC("t2s")
    _windows = windows
    _exact_texts = exact_texts


def _segment(batch):
    """Each sentence as "weight<TAB>tokens": words separated by spaces, "/" where a sentence
    ends and "|" at any other break (a comma, digits, Latin letters)."""
    import jieba

    lines = []
    for weight, text in batch:
        text = _converter.convert(text).strip()
        if not text or text in _exact_texts:
            continue
        if any(
            run[start:start + HELD_OUT_WINDOW] in _windows
            for run in HANZI.findall(text)
            for start in range(len(run) - HELD_OUT_WINDOW + 1)
        ):
            continue
        tokens = []
        position = 0
        for match in HANZI.finditer(text):
            between = text[position:match.start()]
            if position:
                tokens.append("/" if any(c in SENTENCE_END for c in between) else "|")
            elif between.strip():
                tokens.append("|")
            tokens.extend(jieba.cut(match.group(), HMM=False))
            position = match.end()
        if tokens:
            lines.append(f"{weight}\t{' '.join(tokens)}")
    return lines


def segment_corpus(windows, exact_texts, fingerprint):
    """Segments every sentence once and keeps the result in the cache: it takes minutes."""
    batches, batch = [], []
    for item in raw_sentences():
        batch.append(item)
        if len(batch) == 2000:
            batches.append(batch)
            batch = []
    if batch:
        batches.append(batch)
    count = 0
    with multiprocessing.Pool(initializer=_start_worker, initargs=(windows, exact_texts)) as pool, SEGMENTED.open("w", encoding="utf-8") as out:
        out.write(f"# config {fingerprint}\n")
        for lines in pool.imap(_segment, batches, chunksize=4):
            count += len(lines)
            for line in lines:
                out.write(line + "\n")
    print(f"  segmented {count} sentences")


def segmented():
    with SEGMENTED.open(encoding="utf-8") as lines:
        for line in lines:
            if line.startswith("# "):
                continue
            weight, _, tokens = line.rstrip("\n").partition("\t")
            yield int(weight), tokens.split(" ")


def readings(words, counts, standalone_counts):
    """word → [(key, share)], the first the commonest. Characters get every reading that the
    corpus's words use often enough plus standard colloquial IME readings; longer words get
    the one pypinyin reads them with."""
    from pypinyin import Style, lazy_pinyin

    valid = re.compile(r"[a-z]+")
    word_keys = {}
    by_character = defaultdict(Counter)
    for word in words:
        syllables = lazy_pinyin(word, style=Style.NORMAL, errors="ignore")
        if len(syllables) != len(word) or not all(valid.fullmatch(s) for s in syllables):
            continue
        word_keys[word] = syllables
        # For single characters, count only true standalone tokens (not the CHARACTER_WEIGHT
        # multi-char boost) so secondary readings from compounds aren't swamped.
        contribution = counts[word] if len(word) > 1 else standalone_counts[word]
        if contribution > 0:
            for character, syllable in zip(word, syllables):
                by_character[character][syllable] += contribution
    result = {}
    for word, syllables in word_keys.items():
        if len(word) > 1:
            keys = [("".join(syllables), 1.0)]
        elif word in COLLOQUIAL_READINGS:
            keys = list(COLLOQUIAL_READINGS[word])
        else:
            seen = by_character[word]
            if seen:
                total = sum(seen.values())
                ranked = sorted(seen.items(), key=lambda item: (-item[1], item[0]))
                keys = [(key, count / total) for key, count in ranked if count / total >= MIN_READING_SHARE]
            else:
                keys = [(syllables[0], 1.0)]
            keys = [(k, s) for k, s in keys if len(k) > 1 or k in VALID_SINGLE_LETTER_KEYS]
            if not keys and (len(syllables[0]) > 1 or syllables[0] in VALID_SINGLE_LETTER_KEYS):
                keys = [(syllables[0], 1.0)]
        # lüe and nüe as most people type them.
        for key, share in list(keys):
            typed = key.replace("lve", "lue").replace("nve", "nue")
            if typed != key and not any(existing == typed for existing, _ in keys):
                keys.append((typed, share))
        if keys:
            result[word] = keys
    return result


def needs_resegment(fingerprint):
    if "--segment" in sys.argv or not SEGMENTED.exists():
        return True
    with SEGMENTED.open(encoding="utf-8") as lines:
        return lines.readline().strip() != f"# config {fingerprint}"


def build():
    windows, exact_texts = held_out_filters()
    fingerprint = segment_fingerprint(windows, exact_texts)
    if needs_resegment(fingerprint):
        print("zh: segmenting")
        segment_corpus(windows, exact_texts, fingerprint)

    counts = Counter()
    standalone_counts = Counter()
    for weight, tokens in segmented():
        for token in tokens:
            if token not in "/|":
                counts[token] += weight
                if len(token) == 1:
                    standalone_counts[token] += weight
                elif CHARACTER_WEIGHT:
                    for character in token:
                        counts[character] += weight * CHARACTER_WEIGHT
    for character in gb2312_level1_characters():
        if counts[character] < MIN_CHARACTER_COUNT:
            counts[character] = MIN_CHARACTER_COUNT
    kept = [
        word for word, count in counts.items()
        if count >= (MIN_CHARACTER_COUNT if len(word) == 1 else MIN_COUNT)
        and len(word) <= 8
        and (len(word) == 1 or is_gb2312(word))
    ]
    kept.sort(key=lambda word: (-counts[word], word))
    kept = kept[:MAX_WORDS]
    keys_of = readings(kept, counts, standalone_counts)
    kept = [word for word in kept if keys_of.get(word)]
    print(f"zh: {len(kept)} words of {len(counts)} seen")

    # Entries: one per (word, reading). Sorted by key, then count, then the word.
    entries = []
    for word in kept:
        for key, share in keys_of[word]:
            entries.append((key, -counts[word] * share, word))
    entries.sort()
    # No more homophones than a node can count: the rarest go.
    trimmed, run_key, run_length, dropped = [], None, 0, 0
    for entry in entries:
        run_length = run_length + 1 if entry[0] == run_key else 1
        run_key = entry[0]
        if run_length > MAX_HOMOPHONES:
            dropped += 1
            continue
        trimmed.append(entry)
    entries = trimmed
    if dropped:
        print(f"  {dropped} entries dropped from readings with more than {MAX_HOMOPHONES} words")

    words = [""] + [word for _, _, word in entries]
    keys = [""] + [key for key, _, _ in entries]
    entry_counts = [0.0] + [-negative for _, negative, _ in entries]
    total = sum(entry_counts)
    ids_of = defaultdict(list)  # word → its entries' ids
    for index in range(1, len(words)):
        ids_of[words[index]].append(index)
    share_of = {}
    for word, ids in ids_of.items():
        whole = sum(entry_counts[i] for i in ids)
        # The lüe/nüe spellings repeat a reading's whole share, so shares may sum past one.
        for i in ids:
            share_of[i] = entry_counts[i] / counts[word] if counts[word] else entry_counts[i] / whole
    print(f"  {len(words) - 1} entries")

    # Word pairs, counted over the words as written. Token 0 is the sentence start.
    token_id = {word: index + 1 for index, word in enumerate(sorted(ids_of))}
    token_word = {index: word for word, index in token_id.items()}
    shift = 1 << 20
    pairs = Counter()
    for weight, tokens in segmented():
        previous = 0
        # The character before, when the word before was several: it leads on as well.
        previous_character = None
        for token in tokens:
            if token == "/":
                previous, previous_character = 0, None
            elif token == "|":
                previous, previous_character = None, None
            else:
                word = token_id.get(token)
                if word is not None and previous is not None:
                    pairs[previous * shift + word] += weight
                if word is not None and previous_character is not None:
                    pairs[previous_character * shift + word] += weight * CHARACTER_WEIGHT
                last = None
                if len(token) > 1 and CHARACTER_WEIGHT:
                    before = previous
                    for character in token:
                        current = token_id.get(character)
                        if current is not None and before is not None:
                            pairs[before * shift + current] += weight * CHARACTER_WEIGHT
                        before = current
                    last = before
                previous, previous_character = word, last
    previous_totals = Counter()
    for pair, count in pairs.items():
        previous_totals[pair // shift] += count
    kept_pairs = [(pair, count) for pair, count in pairs.items() if count >= MIN_PAIR_COUNT]
    kept_pairs.sort(key=lambda item: (-item[1], item[0]))
    by_previous = defaultdict(list)
    pair_count = 0
    for pair, count in kept_pairs:
        previous, word = divmod(pair, shift)
        previous_ids = [0] if previous == 0 else ids_of[token_word[previous]]
        next_ids = ids_of[token_word[word]]
        if pair_count + len(previous_ids) * len(next_ids) > MAX_PAIRS:
            break
        for next_id in next_ids:
            p = count / previous_totals[previous] * min(1.0, share_of[next_id])
            q = min(255, round(-math.log10(p) * 25))
            for previous_id in previous_ids:
                by_previous[previous_id].append((next_id, q))
                pair_count += 1
    print(f"  {pair_count} pairs kept of {len(pairs)}")

    # Trie over the keys, breadth first, so every node's children are contiguous.
    nodes = [{"char": "\0", "lo": 1, "hi": len(words), "depth": 0}]
    queue = [0]
    while queue:
        next_queue = []
        for index in queue:
            node = nodes[index]
            lo, hi, depth = node["lo"], node["hi"], node["depth"]
            term = 0
            while lo + term < hi and len(keys[lo + term]) == depth:
                term += 1
            node["term"] = term
            node["first"] = len(nodes)
            start, children = lo + term, 0
            while start < hi:
                char = keys[start][depth]
                end = start
                while end < hi and keys[end][depth] == char:
                    end += 1
                next_queue.append(len(nodes))
                nodes.append({"char": char, "lo": start, "hi": end, "depth": depth + 1})
                children += 1
                start = end
            node["count"] = children
        queue = next_queue
    print(f"  {len(nodes)} trie nodes")

    blob, offsets = bytearray(), []
    for form in words:
        offsets.append(len(blob))
        blob += form.encode("utf-8")
    offsets.append(len(blob))
    strings = struct.pack(f"<{len(offsets)}I", *offsets) + bytes(blob)
    strings += b"\0" * (-len(strings) % 4)

    probabilities = [count / total for count in entry_counts]
    unigram = bytes([255] + [min(255, round(-math.log10(p) * 25)) for p in probabilities[1:]])
    unigram += b"\0" * (-len(unigram) % 4)
    running, cumulative = 0.0, [0.0]
    for p in probabilities:
        running += p
        cumulative.append(running)
    cumul = struct.pack(f"<{len(cumulative)}f", *cumulative)
    last = struct.pack(f"<{len(words)}H", *[ord(key[-1]) if key else 0 for key in keys])
    last += b"\0" * (-len(last) % 4)

    node_bytes = bytearray()
    for node in nodes:
        node_bytes += struct.pack("<HBBIII", ord(node["char"]), node["count"], node["term"], node["first"], node["lo"], node["hi"])

    pair_offsets, pair_values = [], []
    for previous in range(len(words)):
        pair_offsets.append(len(pair_values))
        for word, q in sorted(by_previous.get(previous, ())):
            pair_values.append(word << 8 | q)
    pair_offsets.append(len(pair_values))
    bigram = struct.pack(f"<{len(pair_offsets)}I", *pair_offsets) + struct.pack(f"<{len(pair_values)}I", *pair_values)

    by_text = sorted(range(len(words)), key=lambda index: (words[index].encode("utf-8"), index))
    texts = struct.pack(f"<{len(by_text)}I", *by_text)

    sections = [strings, unigram, cumul, last, bytes(node_bytes), bigram, texts]
    header_size = 4 + 4 * 4 + 4 * len(sections)
    section_offsets, cursor = [], header_size
    for section in sections:
        section_offsets.append(cursor)
        cursor += len(section)
    header = b"OWLX" + struct.pack("<4I", 3, len(words), len(nodes), len(pair_values))
    header += struct.pack(f"<{len(sections)}I", *section_offsets)

    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / "lexicon-zh.bin"
    path.write_bytes(header + b"".join(sections))
    print(f"  wrote {path.name}: {path.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    build()
