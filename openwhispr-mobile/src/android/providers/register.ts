import {
  registerTextProvider,
  registerTranscriptionProvider,
} from '@/android/providers/mobileProviders';
import { assemblyAiProvider } from './assemblyai';
import { deepgramProvider } from './deepgram';
import { elevenLabsProvider } from './elevenlabs';
import { geminiTextProvider, geminiTranscriptionProvider } from './gemini';

// Android's own clients: dictation and uploads on a Deepgram, AssemblyAI, Gemini or ElevenLabs
// key, and text on a Gemini key.
registerTranscriptionProvider(deepgramProvider);
registerTranscriptionProvider(assemblyAiProvider);
registerTranscriptionProvider(geminiTranscriptionProvider);
registerTranscriptionProvider(elevenLabsProvider);
registerTextProvider(geminiTextProvider);
