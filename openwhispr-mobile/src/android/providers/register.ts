import {
  registerTextProvider,
  registerTranscriptionProvider,
} from '@/android/providers/mobileProviders';
import { assemblyAiProvider } from './assemblyai';
import { deepgramProvider } from './deepgram';
import { geminiTextProvider, geminiTranscriptionProvider } from './gemini';

// Android's own clients: dictation and uploads on a Deepgram, AssemblyAI or Gemini key, and text
// on a Gemini key.
registerTranscriptionProvider(deepgramProvider);
registerTranscriptionProvider(assemblyAiProvider);
registerTranscriptionProvider(geminiTranscriptionProvider);
registerTextProvider(geminiTextProvider);
