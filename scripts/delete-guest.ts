// Deletes a guest's personal data on request (name and email), keeping their anonymous tickets,
// holds and attendance-log entries, and removes emails sent to them and copied Luma guest rows.
//   npx tsx scripts/delete-guest.ts guest@example.org
import { getContext } from "../src/lib/server/context";
import { anonymizeGuest } from "../src/lib/server/jobs/purge";

const email = (process.argv[2] ?? "").trim().toLowerCase();
if (!email) {
  console.error("usage: npx tsx scripts/delete-guest.ts <email>");
  process.exit(1);
}
const ctx = getContext("script");
const guest = ctx.db.prepare("SELECT id FROM guests WHERE email = ?").get(email) as { id: string } | undefined;
if (!guest) {
  console.log("No guest with that email.");
  process.exit(0);
}
const live = ctx.db
  .prepare("SELECT COUNT(*) AS n FROM rsvps r JOIN holds h ON h.rsvp_id = r.id WHERE r.guest_id = ? AND h.state IN ('invoice_open','held','cancel_requested','settle_requested')")
  .get(guest.id) as { n: number };
if (live.n > 0) {
  console.log(`This guest has ${live.n} live hold(s); deleting now is fine, but the host's door list will show "Deleted guest".`);
}
anonymizeGuest(ctx, guest.id);
const mails = ctx.db.prepare("DELETE FROM emails WHERE to_email = ?").run(email);
// Copies of hosts' Luma guest lists; a host's next sync brings the row back only while the guest
// is still registered on that host's Luma event.
const luma = ctx.db.prepare("DELETE FROM luma_guests WHERE email = ?").run(email);
console.log(`Deleted the guest's name and email, ${mails.changes} email(s) sent to them, and ${luma.changes} copied Luma guest row(s).`);
