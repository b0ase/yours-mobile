import { partNumbers } from '../../account/oneAccount';

/** What a release that stopped half-way says: which tracks are on chain, and what isn't. */
export const publishedSoFar = (tracks: number, of: number) => {
  const nums = (from: number, to: number) => partNumbers(Array.from({ length: to - from }, (_, i) => from + i));
  const done = tracks
    ? `Track${tracks > 1 ? 's' : ''} ${nums(0, tracks)} ${tracks > 1 ? 'are' : 'is'} published`
    : 'Nothing was published';
  const left =
    tracks < of
      ? `track${of - tracks > 1 ? 's' : ''} ${nums(tracks, of)} and the release are not`
      : 'the release is not';
  return tracks
    ? `${done}; ${left}. Add the same files again from the same account to finish: those tracks aren’t paid for twice.`
    : `${done}.`;
};
