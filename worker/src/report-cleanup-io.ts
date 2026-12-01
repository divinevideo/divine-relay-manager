// ABOUTME: The live CleanupIo for the daily report-copy cleanup: confirmed relay point reads by id
// ABOUTME: and the NIP-86 ban and suspension lists, over the worker's real env, logging error names only.
import { queryRelay, RELAY_WALK_PAGE_TIMEOUT_MS } from './relay-profile';
import { callNip86Rpc, type Nip86Env } from './nip86';
import { parsePubkeyList, type CleanupIo } from './report-cleanup';
import { errorNameOnly } from './error-name';

// One list, or null when it cannot be read as a whole. A throw (missing signing
// key, unreadable body) is logged by error name only: no ids or bodies in logs.
async function readList(method: 'listbannedpubkeys' | 'listsuspendedpubkeys', env: Nip86Env): Promise<Set<string> | null> {
  try {
    const read = await callNip86Rpc(method, [], env);
    return read.success ? parsePubkeyList(read.result) : null;
  } catch (err) {
    console.error('[report-cleanup] list read threw:', errorNameOnly(err));
    return null;
  }
}

export function liveCleanupIo(env: Nip86Env): CleanupIo {
  return {
    // One patient read, never retried: a retry would double the relay's load for
    // the same answer. An unconfirmed read is reported as such, events or not.
    async lookup(ids) {
      const result = await queryRelay(
        { ids: [...ids], kinds: [1984], limit: ids.length },
        env.RELAY_URL,
        { timeoutMs: RELAY_WALK_PAGE_TIMEOUT_MS },
      );
      return { confirmed: result.success === true, events: result.events ?? [] };
    },
    async readLists() {
      const [banned, suspended] = await Promise.all([
        readList('listbannedpubkeys', env),
        readList('listsuspendedpubkeys', env),
      ]);
      return banned && suspended ? { banned, suspended } : null;
    },
  };
}
