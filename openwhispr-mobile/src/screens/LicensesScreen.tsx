import React from 'react';
import { ScrollView, View, Pressable, Linking } from 'react-native';
import { Text } from '@/components/ui/Text';
import { readableColumn } from '@/components/ui/readableColumn';
import { isLocalCleanupGgufEnabled } from '@/lib/localCleanupCatalog';

interface LicenseEntry {
  name: string;
  license: string;
  copyright: string;
  note?: string;
  url: string;
}

// Static entries so the screen renders offline — CC-BY attribution must not depend on a network call.
function getLicenseEntries(): LicenseEntry[] {
  const ggufEnabled = isLocalCleanupGgufEnabled();
  return [
    {
      name: 'OpenWhispr Ribbon 1',
      license: 'AGPL-3.0',
      copyright: '© OpenWhispr (fine-tuned from NVIDIA Parakeet TDT 0.6b v3, CC-BY-4.0)',
      note: 'On-device 25-language speech recognition model trained for dictation and spoken code.',
      url: 'https://huggingface.co/OpenWhispr/ribbon-1',
    },
    ...(ggufEnabled
      ? [
          {
            name: 'OpenWhispr Text Edit (0.8B, 2B, 4B)',
            license: 'AGPL-3.0',
            copyright:
              '© OpenWhispr (fine-tuned from Alibaba Cloud Qwen3.5 0.8B, 2B and 4B, Apache-2.0)',
            note: 'On-device dictation cleanup models in GGUF format.',
            url: 'https://huggingface.co/OpenWhispr',
          },
        ]
      : []),
    {
      name: 'NVIDIA Parakeet TDT 0.6b (v2, v3)',
      license: 'CC-BY-4.0',
      copyright: '© NVIDIA Corporation',
      note: 'On-device speech recognition models. CoreML conversion by FluidInference.',
      url: 'https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2',
    },
    {
      name: 'NVIDIA Parakeet TDT-CTC 110M',
      license: 'CC-BY-4.0',
      copyright: '© NVIDIA Corporation',
      note: 'On-device English speech recognition model. CoreML conversion by FluidInference.',
      url: 'https://huggingface.co/nvidia/parakeet-tdt_ctc-110m',
    },
    {
      name: 'Leipzig Corpora Collection',
      license: 'CC BY 4.0',
      copyright: 'D. Goldhahn, T. Eckart and U. Quasthoff, Leipzig Corpora Collection.',
      note: 'English, German, Spanish, French and Simplified Chinese keyboard word and word-pair counts derived from the news, web and Wikipedia corpora. Building Large Monolingual Dictionaries at the Leipzig Corpora Collection (LREC 2012).',
      url: 'https://creativecommons.org/licenses/by/4.0/',
    },
    {
      name: 'Tatoeba',
      license: 'CC BY 2.0 FR',
      copyright: 'Tatoeba sentence contributors (tatoeba.org).',
      note: 'English, German, Spanish, French and Simplified Chinese sentence exports were converted into word and word-pair counts for the keyboard.',
      url: 'https://creativecommons.org/licenses/by/2.0/fr/',
    },
    {
      name: 'Unicode Emoji & CLDR',
      license: 'Unicode License v3',
      copyright: '© Unicode, Inc.',
      note: 'Unicode emoji data and CLDR English, German, Spanish and French emoji names and keywords for the keyboard emoji picker.',
      url: 'https://www.unicode.org/license.txt',
    },
    {
      name: 'FluidAudio',
      license: 'Apache-2.0',
      copyright: '© FluidInference',
      note: 'On-device ASR and speaker-diarization runtime.',
      url: 'https://github.com/FluidInference/FluidAudio',
    },
    {
      name: 'llama.cpp / llama.rn',
      license: 'MIT',
      copyright: '© The ggml authors and llama.rn contributors',
      note: ggufEnabled
        ? 'On-device GGUF inference runtime for OpenWhispr Text Edit.'
        : 'On-device GGUF inference runtime.',
      url: 'https://github.com/ggml-org/llama.cpp',
    },
    {
      name: 'whisper.cpp / whisper.rn',
      license: 'MIT',
      copyright: '© Georgi Gerganov and contributors',
      note: 'On-device Whisper speech recognition.',
      url: 'https://github.com/ggerganov/whisper.cpp',
    },
  ];
}

export default function LicensesScreen() {
  const entries = getLicenseEntries();
  return (
    <ScrollView
      className="flex-1 bg-systemBackground"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={[readableColumn, { padding: 16, paddingBottom: 32 }]}
    >
      <Text className="mb-4 px-1 text-sm text-secondaryLabel">
        OpenWhispr's on-device intelligence is built on these open models, libraries and language
        datasets.
      </Text>

      <View className="gap-3">
        {entries.map((entry) => (
          <Pressable
            key={entry.name}
            onPress={() => Linking.openURL(entry.url)}
            accessibilityRole="link"
            accessibilityLabel={`${entry.name} license details`}
            style={({ pressed }) => ({ opacity: pressed ? 0.85 : 1, borderCurve: 'continuous' })}
            className="rounded-[10px] bg-secondarySystemGroupedBackground p-4"
          >
            <View className="mb-1 flex-row items-center justify-between gap-2">
              <Text className="flex-1 text-[15px] font-semibold text-label">{entry.name}</Text>
              <View
                style={{ borderCurve: 'continuous' }}
                className="rounded-md bg-tertiarySystemFill px-2 py-0.5"
              >
                <Text className="text-[11px] font-semibold text-secondaryLabel">
                  {entry.license}
                </Text>
              </View>
            </View>
            <Text className="text-xs text-secondaryLabel">{entry.copyright}</Text>
            {entry.note ? (
              <Text className="mt-1 text-xs text-tertiaryLabel">{entry.note}</Text>
            ) : null}
          </Pressable>
        ))}
      </View>
    </ScrollView>
  );
}
