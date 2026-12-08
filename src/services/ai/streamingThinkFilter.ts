export interface StreamingTextFilter {
  (chunk: string): string;
  finish: () => string;
}

export type StreamingThinkFilter = StreamingTextFilter;

interface TagFilterConfig {
  openLength: number;
  closeLength: number;
  tags: readonly string[];
  maxPartial: number;
  caseInsensitive: boolean;
  findOpen: (input: string, from: number) => number;
  findClose: (input: string, from: number) => number;
}

function indexOfTag(re: RegExp, input: string, from: number): number {
  re.lastIndex = from;
  const match = re.exec(input);
  return match ? match.index : -1;
}

function maxPartialLength(tags: readonly string[]): number {
  let longest = 0;
  for (const tag of tags) {
    if (tag.length > longest) longest = tag.length;
  }
  return Math.max(0, longest - 1);
}

function getPartialTagSuffix(
  value: string,
  tags: readonly string[],
  maxPartial: number,
  caseInsensitive: boolean
): string {
  const maxLength = Math.min(value.length, maxPartial);
  for (let length = maxLength; length > 0; length -= 1) {
    const suffix = value.slice(-length);
    const needle = caseInsensitive ? suffix.toLowerCase() : suffix;
    if (tags.some((tag) => tag.startsWith(needle))) return suffix;
  }
  return "";
}

function createStreamingTagFilter(config: TagFilterConfig): StreamingTextFilter {
  const { openLength, closeLength, tags, maxPartial, caseInsensitive, findOpen, findClose } =
    config;
  let depth = 0;
  let pending = "";

  const filter = (chunk: string): string => {
    const input = pending + chunk;
    pending = "";
    let visible = "";
    let cursor = 0;

    while (cursor < input.length) {
      const open = findOpen(input, cursor);

      if (depth === 0) {
        const close = findClose(input, cursor);
        const next = open === -1 || (close !== -1 && close < open) ? close : open;
        if (next === -1) {
          const remaining = input.slice(cursor);
          pending = getPartialTagSuffix(remaining, tags, maxPartial, caseInsensitive);
          visible += remaining.slice(0, remaining.length - pending.length);
          break;
        }
        visible += input.slice(cursor, next);
        if (next === open) {
          depth = 1;
          cursor = open + openLength;
        } else {
          cursor = close + closeLength;
        }
        continue;
      }

      const close = findClose(input, cursor);
      if (close !== -1 && (open === -1 || close < open)) {
        depth -= 1;
        cursor = close + closeLength;
      } else if (open !== -1) {
        depth += 1;
        cursor = open + openLength;
      } else {
        pending = getPartialTagSuffix(input.slice(cursor), tags, maxPartial, caseInsensitive);
        break;
      }
    }

    return visible;
  };

  filter.finish = (): string => {
    const trailing = depth === 0 ? pending : "";
    depth = 0;
    pending = "";
    return trailing;
  };

  return filter;
}

const OPEN_TAG = "<think>";
const CLOSE_TAG = "</think>";
const OPEN_RE = /<think>/gi;
const CLOSE_RE = /<\/think>/gi;
const THINK_TAGS = [OPEN_TAG, CLOSE_TAG] as const;

const THINK_FILTER_CONFIG: TagFilterConfig = {
  openLength: OPEN_TAG.length,
  closeLength: CLOSE_TAG.length,
  tags: THINK_TAGS,
  maxPartial: maxPartialLength(THINK_TAGS),
  caseInsensitive: true,
  findOpen: (input, from) => indexOfTag(OPEN_RE, input, from),
  findClose: (input, from) => indexOfTag(CLOSE_RE, input, from),
};

// Filters <think> blocks out of streamed chat deltas, keeping state across
// chunks, including tags split between deltas. Tags match case-insensitively
// and an orphan </think> outside a block is dropped (its surrounding text is
// kept), mirroring stripThinkingTags. Depth is a counter because the first
// </think> in a nested block only closes the inner block. finish() preserves
// a trailing tag-like fragment only when it was outside reasoning.
export function createStreamingThinkFilter(): StreamingThinkFilter {
  return createStreamingTagFilter(THINK_FILTER_CONFIG);
}

const CHANNEL_OPEN = "<|channel>";
const CHANNEL_CLOSE = "<channel|>";
const CHANNEL_TAGS = [CHANNEL_OPEN, CHANNEL_CLOSE] as const;

const CHANNEL_FILTER_CONFIG: TagFilterConfig = {
  openLength: CHANNEL_OPEN.length,
  closeLength: CHANNEL_CLOSE.length,
  tags: CHANNEL_TAGS,
  maxPartial: maxPartialLength(CHANNEL_TAGS),
  caseInsensitive: false,
  findOpen: (input, from) => input.indexOf(CHANNEL_OPEN, from),
  findClose: (input, from) => input.indexOf(CHANNEL_CLOSE, from),
};

// Filters Gemma reasoning channels (`<|channel>thought …<channel|>`) out of
// streamed deltas, holding back a tag split between chunks. Matches tags
// case-sensitively, tracks nested channels via depth, drops an orphan closer,
// and discards an unterminated channel at finish().
export function createStreamingChannelFilter(): StreamingTextFilter {
  return createStreamingTagFilter(CHANNEL_FILTER_CONFIG);
}
