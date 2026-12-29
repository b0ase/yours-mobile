import type { Contact } from '../chat/contacts';
import { saveTextFile } from '../agents/saveText';
import { toCsv } from './abookParse';

/** Export the user's own address book as CSV (names, paymails, handles, keys, private notes). */
export const exportAddressBook = async (contacts: Contact[]) => {
  const rows = contacts.map((c) => {
    const m = c.mine;
    return {
      name: c.name,
      paymail: c.paymail ?? '',
      handle: c.handle ? `$${c.handle}` : '',
      identityKey: c.identityKey ?? '',
      notes: [m?.nick, m?.email, m?.phone, m?.birthday, m?.notes].filter((s) => s?.trim()).join(' · '),
    };
  });
  await saveTextFile(`bwalletx-address-book-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(rows), 'text/csv');
};
