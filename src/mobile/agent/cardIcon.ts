import { cleanDesign, tokenIconFile } from '../tokens/tokenIconArt';
import { mintValues, type MintAnswers, type MintTokenCard } from './askCards';

/**
 * The icon a mint card inscribes for these answers (ActionCards.tsx): their own picture when they uploaded one, the
 * gold icon made from the ticker it mints with ("Make one for me", tokens/tokenIconArt.ts), or none. The price and
 * the confirm sheet count this same file, so what's shown is what's paid for.
 */
export const cardIcon = (card: MintTokenCard, answers: MintAnswers, picked: File | null): File | null =>
  answers.icon === 'picked'
    ? picked
    : answers.icon === 'made'
      ? tokenIconFile(mintValues(card, answers).ticker, cleanDesign(answers.iconDesign))
      : null;
