import orukIcon from "@/assets/icons/providers/oruk.webp";
import openwhisprIcon from "@/assets/logo.svg";
import openaiIcon from "@/assets/icons/providers/openai.svg";
import anthropicIcon from "@/assets/icons/providers/anthropic.svg";
import geminiIcon from "@/assets/icons/providers/gemini.svg";
import llamaIcon from "@/assets/icons/providers/llama.svg";
import mistralIcon from "@/assets/icons/providers/mistral.svg";
import sarvamIcon from "@/assets/icons/providers/sarvam.svg";
import qwenIcon from "@/assets/icons/providers/qwen.svg";
import groqIcon from "@/assets/icons/providers/groq.svg";
// The square brand tile (green field, white mark) rather than the bare eye: the
// eye SVG is 163x108, and ProviderIcon renders a square img, so it came out
// squashed in every row. WebP because NVIDIA ships the tile as raster art.
import nvidiaIcon from "@/assets/icons/providers/nvidia.webp";
import cohereIcon from "@/assets/icons/providers/cohere.svg";
import openaiOssIcon from "@/assets/icons/providers/openai-oss.svg";
import gemmaIcon from "@/assets/icons/providers/gemma.svg";
import liquidaiIcon from "@/assets/icons/providers/liquidai.svg";
import bedrockIcon from "@/assets/icons/providers/bedrock.svg";
import azureIcon from "@/assets/icons/providers/azure.svg";
import vertexIcon from "@/assets/icons/providers/vertex.svg";
import xaiIcon from "@/assets/icons/providers/xai.svg";
import cortiIcon from "@/assets/icons/providers/corti.svg";
import openrouterIcon from "@/assets/icons/providers/openrouter.svg";
import tinfoilIcon from "@/assets/icons/providers/tinfoil.svg";
import deepgramIcon from "@/assets/icons/providers/deepgram.svg";
import assemblyaiIcon from "@/assets/icons/providers/assemblyai.svg";
// The square ZM mark rather than the wordmark, which is too wide to read in a
// square icon slot. PNG because the mark is raster art.
import zoomScribeIcon from "@/assets/icons/providers/zoom.png";
import elevenlabsIcon from "@/assets/icons/providers/elevenlabs.svg";
import scalewayIcon from "@/assets/icons/providers/scaleway.svg";

export const PROVIDER_ICONS: Record<string, string> = {
  openwhispr: openwhisprIcon,
  "openwhispr-local": openwhisprIcon,
  oruk: orukIcon,
  openai: openaiIcon,
  whisper: openaiIcon,
  anthropic: anthropicIcon,
  gemini: geminiIcon,
  llama: llamaIcon,
  mistral: mistralIcon,
  sarvam: sarvamIcon,
  qwen: qwenIcon,
  groq: groqIcon,
  nvidia: nvidiaIcon,
  cohere: cohereIcon,
  "openai-oss": openaiOssIcon,
  gemma: gemmaIcon,
  liquidai: liquidaiIcon,
  bedrock: bedrockIcon,
  azure: azureIcon,
  vertex: vertexIcon,
  xai: xaiIcon,
  corti: cortiIcon,
  openrouter: openrouterIcon,
  tinfoil: tinfoilIcon,
  deepgram: deepgramIcon,
  assemblyai: assemblyaiIcon,
  zoom: zoomScribeIcon,
  elevenlabs: elevenlabsIcon,
  scaleway: scalewayIcon
};

export function getProviderIcon(provider: string): string | undefined {
  return PROVIDER_ICONS[provider];
}

export const MONOCHROME_PROVIDERS = [
  "openai",
  "whisper",
  "anthropic",
  "openai-oss",
  "liquidai",
  "xai",
  "corti",
  "openrouter",
  "tinfoil",
  "assemblyai",
  "elevenlabs",
  "sarvam",
] as const;

export function isMonochromeProvider(provider: string): boolean {
  return (MONOCHROME_PROVIDERS as readonly string[]).includes(provider);
}

// OpenRouter-style provider prefixes (the slug before "/") → our internal icon keys.
const REMOTE_PROVIDER_ALIASES: Record<string, string> = {
  google: "gemini",
  "meta-llama": "llama",
  meta: "llama",
  mistralai: "mistral",
  "x-ai": "xai",
  amazon: "bedrock",
};

// Resolves the icon for a remote provider prefix (e.g. "openai" from "openai/gpt-4").
// A model family with its own icon wins over the publisher prefix, so
// "google/gemma-7b" gets the Gemma icon rather than Gemini's.
export function getRemoteProviderIcon(
  prefix: string,
  modelName?: string
): {
  icon: string | undefined;
  invertInDark: boolean;
} {
  const base = prefix.startsWith("~") ? prefix.slice(1) : prefix;
  const family = modelName?.split(/[-.:@ ]/, 1)[0].toLowerCase();
  const key = family && PROVIDER_ICONS[family] ? family : (REMOTE_PROVIDER_ALIASES[base] ?? base);
  return { icon: PROVIDER_ICONS[key], invertInDark: isMonochromeProvider(key) };
}
