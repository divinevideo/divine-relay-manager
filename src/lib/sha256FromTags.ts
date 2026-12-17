// ABOUTME: Finds a media file's sha256 in an event's tags, for the AI detection and Hive cards.
// ABOUTME: x tag first, then an imeta "x " entry, then any 64-hex run in a url or imeta tag.

import { canonicalHex64 } from '../../shared/hex-id';

export function extractSha256FromTags(tags: string[][]): string | null {
  // Check for 'x' tag (file hash)
  const xHash = canonicalHex64(tags.find(t => t[0] === 'x')?.[1]);
  if (xHash) return xHash;

  // Check imeta tags for sha256
  for (const tag of tags) {
    if (tag[0] === 'imeta') {
      for (let i = 1; i < tag.length; i++) {
        const part = tag[i];
        if (part.startsWith('x ')) {
          const hash = canonicalHex64(part.slice(2));
          if (hash) return hash;
        }
      }
    }
  }

  // Check URLs for sha256 patterns. A search inside the text, not a check of
  // a whole value, so it stays a regex rather than canonicalHex64.
  for (const tag of tags) {
    if (tag[0] === 'url' || tag[0] === 'imeta') {
      const urlMatch = tag.join(' ').match(/([a-f0-9]{64})/i);
      if (urlMatch) {
        return urlMatch[1].toLowerCase();
      }
    }
  }

  return null;
}
