const OPEN_TAG = "<think>";
const CLOSE_TAG = "</think>";
const OPEN_RE = /<think>/gi;
const CLOSE_RE = /<\/think>/gi;
const THINK_TAGS = [OPEN_TAG, CLOSE_TAG] as const;

export interface StreamingThinkFilter {
  (chunk: string): string;
  finish: () => string;
}

function indexOfTag(re: RegExp, input: string, from: number): number {
  re.lastIndex = from;
  const match = re.exec(input);
  return match ? match.index : -1;
}

function getPartialTagSuffix(value: string, tags: readonly string[]): string {
  const longestTag = Math.max(...tags.map((tag) => tag.length));
  const maxLength = Math.min(value.length, longestTag - 1);
  for (let length = maxLength; length > 0; length -= 1) {
    const suffix = value.slice(-length);
    if (tags.some((tag) => tag.startsWith(suffix.toLowerCase()))) return suffix;
  }
  return "";
}

// Filters <think> blocks out of streamed chat deltas, keeping state across
// chunks, including tags split between deltas. Tags match case-insensitively
// and an orphan </think> outside a block is dropped (its surrounding text is
// kept), mirroring stripThinkingTags. Depth is a counter because the first
// </think> in a nested block only closes the inner block. finish() preserves
// a trailing tag-like fragment only when it was outside reasoning.
export function createStreamingThinkFilter(): StreamingThinkFilter {
  let depth = 0;
  let pending = "";

  const filter = (chunk: string): string => {
    const input = pending + chunk;
    pending = "";
    let visible = "";
    let cursor = 0;

    while (cursor < input.length) {
      const open = indexOfTag(OPEN_RE, input, cursor);

      if (depth === 0) {
        const close = indexOfTag(CLOSE_RE, input, cursor);
        const next = open === -1 || (close !== -1 && close < open) ? close : open;
        if (next === -1) {
          const remaining = input.slice(cursor);
          pending = getPartialTagSuffix(remaining, THINK_TAGS);
          visible += remaining.slice(0, remaining.length - pending.length);
          break;
        }
        visible += input.slice(cursor, next);
        if (next === open) {
          depth = 1;
          cursor = open + OPEN_TAG.length;
        } else {
          cursor = close + CLOSE_TAG.length;
        }
        continue;
      }

      const close = indexOfTag(CLOSE_RE, input, cursor);
      if (close !== -1 && (open === -1 || close < open)) {
        depth -= 1;
        cursor = close + CLOSE_TAG.length;
      } else if (open !== -1) {
        depth += 1;
        cursor = open + OPEN_TAG.length;
      } else {
        pending = getPartialTagSuffix(input.slice(cursor), THINK_TAGS);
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

const CHANNEL_OPEN = "<|channel>";
const CHANNEL_CLOSE = "<channel|>";
const CHANNEL_TAGS = [CHANNEL_OPEN, CHANNEL_CLOSE] as const;

// Filters Gemma reasoning channels (`<|channel>thought …<channel|>`) out of
// streamed deltas, holding back a tag split between chunks. An orphan closing
// marker is dropped; an unterminated channel at finish() is discarded.
export function createStreamingChannelFilter(): StreamingThinkFilter {
  let inChannel = false;
  let pending = "";

  const filter = (chunk: string): string => {
    let input = pending + chunk;
    pending = "";
    let visible = "";

    while (input.length > 0) {
      if (inChannel) {
        const close = input.indexOf(CHANNEL_CLOSE);
        if (close === -1) {
          pending = getPartialTagSuffix(input, [CHANNEL_CLOSE]);
          return visible;
        }
        inChannel = false;
        input = input.slice(close + CHANNEL_CLOSE.length);
        continue;
      }
      const open = input.indexOf(CHANNEL_OPEN);
      const close = input.indexOf(CHANNEL_CLOSE);
      const next = open === -1 || (close !== -1 && close < open) ? close : open;
      if (next === -1) {
        pending = getPartialTagSuffix(input, CHANNEL_TAGS);
        return visible + input.slice(0, input.length - pending.length);
      }
      visible += input.slice(0, next);
      if (next === open) {
        inChannel = true;
        input = input.slice(open + CHANNEL_OPEN.length);
      } else {
        input = input.slice(close + CHANNEL_CLOSE.length);
      }
    }
    return visible;
  };

  filter.finish = (): string => {
    const trailing = inChannel ? "" : pending;
    inChannel = false;
    pending = "";
    return trailing;
  };

  return filter;
}
