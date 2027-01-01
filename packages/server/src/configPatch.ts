/** Applying a host's rule changes to a room, with the cross-field checks zod can't see. */
import type { RuleConfig } from '@hp/engine';
import type { ConfigPatch } from '@hp/protocol';

type ConfigPatchResult =
  | { ok: true; config: RuleConfig }
  | { ok: false; code: string; params: Record<string, string | number> };

/**
 * Applies a host config patch on top of `current`. The client always sends a
 * COMPLETE config (there is no named base ruleset on the wire), but individual
 * fields are still merged so partial patches (e.g. a lone `players` change)
 * work. Cross-field validity that the per-field zod schema cannot see is
 * enforced on the RESULT; an invalid patch is rejected wholesale (the room
 * config is left untouched).
 */
export function applyConfigPatch(current: RuleConfig, patch: ConfigPatch): ConfigPatchResult {
  const bad = (field: string): ConfigPatchResult => ({
    ok: false,
    code: 'error.badConfig',
    params: { field },
  });
  const next: RuleConfig = { ...current };
  const nextMut = next as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) nextMut[key] = value;
  }
  // Koinipakka options exist only in the 2-3p modes...
  if (next.players === 4) {
    if (patch.talonSize !== undefined) return bad('talonSize');
    if (patch.openTalon !== undefined) return bad('openTalon');
  } else if (patch.exchangeCount !== undefined) {
    // ...and the partner exchange only in 4p.
    return bad('exchangeCount');
  }
  if (next.maxBid !== null && next.minBid > next.maxBid) return bad('minBid');
  // Bid bounds must be bidStep-aligned or forced openings/maxBid become unreachable.
  if (next.minBid % next.bidStep !== 0) return bad('minBid');
  if (next.maxBid !== null && next.maxBid % next.bidStep !== 0) return bad('maxBid');
  return { ok: true, config: next };
}
