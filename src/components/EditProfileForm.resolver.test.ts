// ABOUTME: Pins the profile form's resolver against the zod 4 schema contract.
// ABOUTME: zod 4's ZodError exposes `.issues`, not `.errors`, so only a
// ABOUTME: zod-4-aware resolver maps validation failures instead of throwing.

import { describe, expect, it } from 'vitest';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { NSchema as n, type NostrEvent, type NostrMetadata } from '@nostrify/nostrify';

const options = {
  criteriaMode: 'firstError',
  fields: {},
  shouldUseNativeValidation: false,
} as const;

describe('EditProfileForm resolver', () => {
  it('returns parsed values for valid metadata', async () => {
    const resolver = zodResolver(n.metadata() as z.ZodType<NostrMetadata, NostrMetadata>);
    const values: NostrMetadata = { name: 'Test', picture: 'https://example.com/p.png' };

    await expect(resolver(values, undefined, options)).resolves.toEqual({
      errors: {},
      values,
    });
  });

  it('maps schema failures to field errors instead of throwing', async () => {
    const resolver = zodResolver(n.event() as z.ZodType<NostrEvent, NostrEvent>);
    const result = await resolver({ id: 'a'.repeat(64) } as NostrEvent, undefined, options);

    expect(result.values).toEqual({});
    expect(Object.keys(result.errors).sort()).toEqual([
      'content',
      'created_at',
      'kind',
      'pubkey',
      'sig',
      'tags',
    ]);
    expect(result.errors.kind).toMatchObject({ type: 'invalid_type' });
  });
});
