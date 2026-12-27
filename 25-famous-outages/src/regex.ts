/** Searches like a backtracking engine for x*x*=x* where x is any character. Calls step for every attempt. */
export function matchesGreedily(text: string, step: () => void) {
  // .* takes everything and then gives back character by character. Two in a row do that for each other's every step.
  for (let first = text.length; first >= 0; first--) {
    for (let second = text.length; second >= first; second--) {
      step();
      if (text[second] === '=') return true;
    }
  }
  return false;
}
