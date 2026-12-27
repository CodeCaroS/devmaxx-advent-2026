// One number that sorts by score first and by time second: whoever reached a score earlier stands above.
// Redis keeps scores as doubles, exact up to 2^53. 22 bits hold the seconds of a season (up to 48 days), 31 bits the score.
const TIME = 2 ** 22;
export const MAX_SCORE = 2 ** 31 - 1;
export const MAX_SEASON_DAYS = 48;

export const pack = (score: number, secondsIntoSeason: number) => score * TIME + (TIME - 1 - secondsIntoSeason);
export const scoreOf = (packed: number) => Math.floor(packed / TIME);
