#!/bin/sh
# Downloads the raw corpora the lexicon builder and the benchmark builders read.
# Each download lands in its own directory under data/.cache (git-ignored). Nothing here is executed.
set -eu
cache="$(cd "$(dirname "$0")/.." && pwd)/data/.cache"
fetch() { # name url file
  mkdir -p "$cache/$1"
  if [ ! -s "$cache/$1/$3" ]; then
    curl -fsSL --retry 5 -C - -A 'openwhispr-keyboard-data/1.0' -o "$cache/$1/$3.part" "$2" && mv "$cache/$1/$3.part" "$cache/$1/$3"
  fi
}
L=https://downloads.wortschatz-leipzig.de/corpora
# Bundled lexicon sources (Leipzig Corpora Collection, CC BY 4.0; Tatoeba, CC BY 2.0 FR)
pids=""
bg_fetch() {
  fetch "$@" &
  pids="$pids $!"
}
bg_fetch leipzig-eng-news "$L/eng_news_2020_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-eng-web "$L/eng-com_web-public_2018_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-eng-wiki "$L/eng_wikipedia_2016_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-deu-news "$L/deu_news_2020_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-deu-web "$L/deu-de_web-public_2019_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-deu-wiki "$L/deu_wikipedia_2021_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-spa-news "$L/spa_news_2020_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-spa-web "$L/spa_web_2016_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-spa-wiki "$L/spa_wikipedia_2021_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-fra-news "$L/fra_news_2020_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-fra-web "$L/fra-fr_web_2013_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-fra-wiki "$L/fra_wikipedia_2021_1M.tar.gz" corpus.tar.gz
bg_fetch leipzig-zho-wiki "$L/zho_wikipedia_2018_1M.tar.gz" corpus.tar.gz
bg_fetch tatoeba-eng https://downloads.tatoeba.org/exports/per_language/eng/eng_sentences.tsv.bz2 sentences.tsv.bz2
bg_fetch tatoeba-deu https://downloads.tatoeba.org/exports/per_language/deu/deu_sentences.tsv.bz2 sentences.tsv.bz2
bg_fetch tatoeba-spa https://downloads.tatoeba.org/exports/per_language/spa/spa_sentences.tsv.bz2 sentences.tsv.bz2
bg_fetch tatoeba-fra https://downloads.tatoeba.org/exports/per_language/fra/fra_sentences.tsv.bz2 sentences.tsv.bz2
bg_fetch tatoeba-cmn https://downloads.tatoeba.org/exports/per_language/cmn/cmn_sentences.tsv.bz2 sentences.tsv.bz2
# Benchmark sources (independent of the bundle)
U=https://raw.githubusercontent.com/UniversalDependencies
for s in train dev test; do
  fetch ud-en-ewt "$U/UD_English-EWT/master/en_ewt-ud-$s.conllu" "$s.conllu"
  fetch ud-de-gsd "$U/UD_German-GSD/master/de_gsd-ud-$s.conllu" "$s.conllu"
  fetch ud-es-gsd "$U/UD_Spanish-GSD/master/es_gsd-ud-$s.conllu" "$s.conllu"
  fetch ud-fr-gsd "$U/UD_French-GSD/master/fr_gsd-ud-$s.conllu" "$s.conllu"
  fetch ud-zh-gsdsimp "$U/UD_Chinese-GSDSimp/master/zh_gsdsimp-ud-$s.conllu" "$s.conllu"
done
fetch ud-en-ewt "$U/UD_English-EWT/master/LICENSE.txt" LICENSE.txt
fetch ud-de-gsd "$U/UD_German-GSD/master/LICENSE.txt" LICENSE.txt
fetch ud-es-gsd "$U/UD_Spanish-GSD/master/LICENSE.txt" LICENSE.txt
fetch ud-fr-gsd "$U/UD_French-GSD/master/LICENSE.txt" LICENSE.txt
fetch ud-zh-gsdsimp "$U/UD_Chinese-GSDSimp/master/LICENSE.txt" LICENSE.txt
H=https://raw.githubusercontent.com/hermitdave/FrequencyWords/master
fetch opensubtitles-freq "$H/content/2018/en/en_50k.txt" en_50k.txt
fetch opensubtitles-freq "$H/content/2018/de/de_50k.txt" de_50k.txt
fetch opensubtitles-freq "$H/content/2018/es/es_50k.txt" es_50k.txt
fetch opensubtitles-freq "$H/content/2018/fr/fr_50k.txt" fr_50k.txt
fetch opensubtitles-freq "$H/content/2018/zh_cn/zh_cn_50k.txt" zh_cn_50k.txt
fetch opensubtitles-freq "$H/LICENSE" LICENSE
fetch wikipedia-misspellings-en "https://en.wikipedia.org/wiki/Wikipedia:Lists_of_common_misspellings/For_machines?action=raw" list.txt
for page in A B C D E F G H I J K L M N O PQ R S T U V W XYZ; do
  fetch wikipedia-tippfehler-de "https://de.wikipedia.org/wiki/Wikipedia:Liste_von_Tippfehlern/$page?action=raw" "$page.txt"
done
fetch wikipedia-rechtschreibpruefung-de "https://de.wikipedia.org/wiki/Wikipedia:Helferlein/Rechtschreibpr%C3%BCfung/Wortliste?action=raw" list.txt
fetch wikipedia-corrector-es "https://es.wikipedia.org/wiki/Wikipedia:Corrector_ortogr%C3%A1fico/Listado?action=raw" list.txt
fetch wikipedia-fautes-fr "https://fr.wikipedia.org/wiki/Wikip%C3%A9dia:Liste_de_fautes_d%27orthographe_courantes?action=raw" list.txt
# Emoji (Unicode License v3)
C=https://raw.githubusercontent.com/unicode-org/cldr/main/common
for l in en de es fr zh; do
  fetch cldr "$C/annotations/$l.xml" "annotations-$l.xml"
  fetch cldr "$C/annotationsDerived/$l.xml" "annotationsDerived-$l.xml"
done
fetch emoji https://unicode.org/Public/emoji/latest/emoji-test.txt emoji-test.txt
status=0
for pid in $pids; do
  wait "$pid" || status=1
done
exit "$status"
