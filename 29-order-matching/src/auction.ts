type Level = { price: number; quantity: number };

/**
 * One price for everybody at the open: the one at which most shares change hands. If several fit, the one that
 * leaves the least over, then the one closest to the last known price, then the lower one.
 */
export function auctionPrice(buys: Level[], sells: Level[], reference: number): { price: number; volume: number } | null {
  let best: { price: number; volume: number; rest: number; far: number } | null = null;
  const prices = [...new Set([...buys, ...sells].map((l) => l.price))].sort((a, b) => a - b);
  // Going up, sellers join and buyers drop out.
  const [selling, buying] = [new Map(sells.map((l) => [l.price, l.quantity])), new Map(buys.map((l) => [l.price, l.quantity]))];
  let supply = 0;
  let demand = buys.reduce((sum, l) => sum + l.quantity, 0);
  for (const price of prices) {
    supply += selling.get(price) ?? 0;
    const here = { price, volume: Math.min(supply, demand), rest: Math.abs(supply - demand), far: Math.abs(price - reference) };
    if (here.volume > 0 && (!best || here.volume > best.volume || (here.volume === best.volume && (here.rest < best.rest || (here.rest === best.rest && here.far < best.far))))) best = here;
    demand -= buying.get(price) ?? 0;
  }
  return best && { price: best.price, volume: best.volume };
}
